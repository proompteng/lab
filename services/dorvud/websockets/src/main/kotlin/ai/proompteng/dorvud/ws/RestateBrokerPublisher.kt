package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.util.concurrent.atomic.AtomicLong

private val brokerIdentityPattern = Regex("[a-f0-9]{64}")
private val sourceRevisionPattern = Regex("[a-f0-9]{40}")
private val publisherJson = Json { encodeDefaults = true }
internal const val RESTATE_IDEMPOTENCY_HEADER = "idempotency-key"
internal const val BROKER_SOURCE_PROJECTION_CONTRACT = "bayn.broker-source-projection.v1"
internal const val DEFAULT_BROKER_QUEUE_CAPACITY = 64

internal class OrderedBrokerQueue<T : Any>(
  private val capacity: Int = DEFAULT_BROKER_QUEUE_CAPACITY,
  private val coalesce: (existingTail: T, incoming: T) -> T? = { _, _ -> null },
) {
  init {
    require(capacity > 0) { "broker delivery queue capacity must be positive" }
  }

  private val lock = Mutex()
  private val items = ArrayDeque<T>()
  private var closed = false
  private val itemAvailable = Channel<Unit>(Channel.CONFLATED)
  private val spaceAvailable = Channel<Unit>(Channel.CONFLATED)
  private val coalescedCounter = AtomicLong(0)

  val coalescedCount: Long
    get() = coalescedCounter.get()

  suspend fun enqueue(item: T) {
    while (true) {
      val enqueued =
        lock.withLock {
          check(!closed) { "broker delivery queue is closed" }
          if (items.isNotEmpty()) {
            val merged = coalesce(items.last(), item)
            if (merged != null) {
              items[items.lastIndex] = merged
              coalescedCounter.incrementAndGet()
              return
            }
          }
          if (items.size < capacity) {
            items.addLast(item)
            itemAvailable.trySend(Unit)
            true
          } else {
            false
          }
        }
      if (enqueued) return
      spaceAvailable.receive()
    }
  }

  suspend fun receiveOrNull(): T? {
    while (true) {
      lock.withLock {
        if (items.isNotEmpty()) {
          val head = items.removeFirst()
          spaceAvailable.trySend(Unit)
          return head
        }
        if (closed) return null
      }
      itemAvailable.receive()
    }
  }

  suspend fun close() {
    lock.withLock {
      if (closed) return
      closed = true
      itemAvailable.trySend(Unit)
      spaceAvailable.trySend(Unit)
    }
  }
}

internal class BrokerIngressUnavailable(
  val stage: BrokerFeedStage,
  val status: Int,
) : IOException("Restate broker ingress unavailable: $stage ($status)")

internal data class BrokerDeliveryIdentity(
  val eventId: String,
  val deliveryId: String,
)

internal fun brokerDeliveryIdentity(
  sourceRevision: String,
  credentialHash: String,
  sessionId: String,
  handler: String,
  eventId: String,
): BrokerDeliveryIdentity {
  require(sourceRevision.matches(sourceRevisionPattern)) { "broker delivery source revision is not canonical" }
  require(credentialHash.matches(brokerIdentityPattern)) { "broker delivery credential identity is not canonical" }
  require(sessionId.isNotBlank()) { "broker delivery session is empty" }
  require(handler in setOf("notify", "ingest", "catchup", "heartbeat")) { "broker delivery handler is invalid" }
  require(eventId.matches(brokerIdentityPattern)) { "broker delivery event id is not canonical" }
  return BrokerDeliveryIdentity(
    eventId = eventId,
    deliveryId = brokerFeedSha256("$sourceRevision\n$credentialHash\n$sessionId\n$handler\n$eventId"),
  )
}

internal class RestateBrokerPublisher(
  private val client: HttpClient,
  ingressUrl: String,
  private val sourceRevision: String,
  private val retryDelaysMs: List<Long> = listOf(50, 200, 500, 1_000),
) {
  private val ingressUrl = ingressUrl.trimEnd('/')

  private fun requireDelivery(delivery: BrokerDeliveryIdentity) {
    require(delivery.eventId.matches(brokerIdentityPattern)) { "broker delivery event id is not canonical" }
    require(delivery.deliveryId.matches(brokerIdentityPattern)) { "broker transport delivery id is not canonical" }
  }

  suspend fun publish(
    key: String,
    delivery: BrokerDeliveryIdentity,
    notification: SignedBrokerNotification,
  ) {
    require(key.matches(brokerIdentityPattern)) { "broker notification key is not a canonical identity hash" }
    requireDelivery(delivery)
    retry { post(key, delivery, notification) }
  }

  suspend fun activityCursor(key: String): BrokerActivityCursorReceipt {
    require(key.matches(brokerIdentityPattern)) { "broker activity key is not a canonical identity hash" }
    return retry { postActivityCursor(key) }
  }

  suspend fun publishActivity(
    key: String,
    delivery: BrokerDeliveryIdentity,
    activity: SignedBrokerActivity,
  ): BrokerActivityCursorReceipt = publishActivityMessage(key, delivery, activity, BrokerFeedStage.INGEST)

  suspend fun completeActivityCatchup(
    key: String,
    delivery: BrokerDeliveryIdentity,
    activity: SignedBrokerActivity,
  ): BrokerActivityCursorReceipt = publishActivityMessage(key, delivery, activity, BrokerFeedStage.CATCHUP)

  suspend fun publishActivityHeartbeat(
    key: String,
    delivery: BrokerDeliveryIdentity,
    activity: SignedBrokerActivity,
  ): BrokerActivityCursorReceipt = publishActivityMessage(key, delivery, activity, BrokerFeedStage.HEARTBEAT)

  private suspend fun publishActivityMessage(
    key: String,
    delivery: BrokerDeliveryIdentity,
    activity: SignedBrokerActivity,
    handler: BrokerFeedStage,
  ): BrokerActivityCursorReceipt {
    require(key.matches(brokerIdentityPattern)) { "broker activity key is not a canonical identity hash" }
    requireDelivery(delivery)
    return retry { postActivity(key, delivery, activity, handler) }
  }

  private suspend fun <A> retry(action: suspend () -> A): A {
    for (attempt in 0..retryDelaysMs.size) {
      try {
        return action()
      } catch (failure: IOException) {
        if (attempt == retryDelaysMs.size) throw failure
        delay(retryDelaysMs[attempt])
      }
    }
    error("broker publication retry exhausted without an attempt")
  }

  private suspend fun post(
    key: String,
    delivery: BrokerDeliveryIdentity,
    notification: SignedBrokerNotification,
  ) {
    val response =
      client.post("$ingressUrl/BaynBrokerObservations/$key/notify") {
        contentType(ContentType.Application.Json)
        header(RESTATE_IDEMPOTENCY_HEADER, delivery.deliveryId)
        setBody(publisherJson.encodeToString(notification))
      }
    verifyReceipt(BrokerFeedStage.NOTIFY, response.status.value, response.bodyAsText(), delivery.eventId)
  }

  private suspend fun postActivityCursor(key: String): BrokerActivityCursorReceipt {
    val response =
      client.post("$ingressUrl/BaynBrokerActivities/$key/cursor") {
        contentType(ContentType.Application.Json)
        setBody("{}")
      }
    return activityReceipt(BrokerFeedStage.CURSOR, response.status.value, response.bodyAsText(), null)
  }

  private suspend fun postActivity(
    key: String,
    delivery: BrokerDeliveryIdentity,
    activity: SignedBrokerActivity,
    handler: BrokerFeedStage,
  ): BrokerActivityCursorReceipt {
    val response =
      client.post("$ingressUrl/BaynBrokerActivities/$key/${handler.name.lowercase()}") {
        contentType(ContentType.Application.Json)
        header(RESTATE_IDEMPOTENCY_HEADER, delivery.deliveryId)
        setBody(publisherJson.encodeToString(activity))
      }
    return activityReceipt(handler, response.status.value, response.bodyAsText(), delivery.eventId)
  }

  private fun verifyReceipt(
    stage: BrokerFeedStage,
    status: Int,
    body: String,
    expectedEventId: String?,
  ): JsonObject {
    fun reject(reason: BrokerFeedReason): Nothing = throw BrokerFeedRejection(stage, reason, status)
    if (status == 408 || status == 429 || status >= 500) {
      throw BrokerIngressUnavailable(stage, status)
    }
    if (status !in 200..299) reject(BrokerFeedReason.HTTP_REJECTED)
    val receipt =
      try {
        Json.parseToJsonElement(body) as? JsonObject ?: reject(BrokerFeedReason.INVALID_RECEIPT)
      } catch (_: IllegalArgumentException) {
        reject(BrokerFeedReason.INVALID_RECEIPT)
      }
    if (receipt["sourceRevision"] != JsonPrimitive(sourceRevision)) reject(BrokerFeedReason.SOURCE_REVISION_MISMATCH)
    val contract =
      if (stage == BrokerFeedStage.NOTIFY) BROKER_SOURCE_PROJECTION_CONTRACT else BROKER_ACTIVITY_PROJECTION_CONTRACT
    if (receipt["projectionContract"] != JsonPrimitive(contract)) reject(BrokerFeedReason.PROJECTION_CONTRACT_MISMATCH)
    if (expectedEventId != null &&
      (receipt["accepted"] != JsonPrimitive(true) || receipt["eventId"] != JsonPrimitive(expectedEventId))
    ) {
      reject(BrokerFeedReason.EVENT_MISMATCH)
    }
    return receipt
  }

  private fun activityReceipt(
    stage: BrokerFeedStage,
    status: Int,
    body: String,
    expectedEventId: String?,
  ): BrokerActivityCursorReceipt {
    val receipt = verifyReceipt(stage, status, body, expectedEventId)
    return BrokerActivityCursorReceipt(
      cursor = receipt["cursor"]?.jsonPrimitive?.contentOrNull,
      caughtUp =
        receipt["caughtUp"]?.jsonPrimitive?.booleanOrNull
          ?: throw BrokerFeedRejection(stage, BrokerFeedReason.INVALID_RECEIPT, status),
      replayFromId = receipt["replayFromId"]?.jsonPrimitive?.contentOrNull,
      replayUntilId = receipt["replayUntilId"]?.jsonPrimitive?.contentOrNull,
      completionHash = receipt["completionHash"]?.jsonPrimitive?.contentOrNull,
      fillFeeComplete =
        receipt["fillFeeComplete"]?.jsonPrimitive?.booleanOrNull
          ?: throw BrokerFeedRejection(stage, BrokerFeedReason.INVALID_RECEIPT, status),
      sourceRevision = sourceRevision,
    )
  }
}
