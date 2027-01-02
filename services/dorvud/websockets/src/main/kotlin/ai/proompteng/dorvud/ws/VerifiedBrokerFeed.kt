package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal const val BROKER_NOTIFICATION_VERSION = "bayn.broker-notification.v1"
private val brokerFeedJson =
  Json {
    encodeDefaults = true
    classDiscriminator = "_tag"
  }
private val brokerFeedTime = DateTimeFormatterBuilder().appendInstant(3).toFormatter()

internal class BrokerFeedConnection(
  val accountId: String,
  val keyId: String,
  val secretKey: String,
  val sourceRevision: String,
  val accountUrl: String = "https://paper-api.alpaca.markets/v2/account",
  val streamUrl: String = "wss://paper-api.alpaca.markets/stream",
  val activityUrl: String = "https://paper-api.alpaca.markets/v2beta1/events/activities",
) {
  suspend fun verifyAccount(client: HttpClient): JsonObject {
    val response =
      client.get(accountUrl) {
        header("APCA-API-KEY-ID", keyId)
        header("APCA-API-SECRET-KEY", secretKey)
      }
    if (response.status != HttpStatusCode.OK) {
      throw BrokerFeedRejection(BrokerFeedStage.ACCOUNT, BrokerFeedReason.HTTP_REJECTED, response.status.value)
    }
    val account = Json.parseToJsonElement(response.body<String>()) as? JsonObject
    if (account?.get("id") != JsonPrimitive(accountId)) {
      throw BrokerFeedRejection(BrokerFeedStage.ACCOUNT, BrokerFeedReason.ACCOUNT_MISMATCH, response.status.value)
    }
    return account
  }
}

@Serializable
internal data class VerifiedBrokerSession(
  val identityHash: String,
  val accountId: String,
  val environment: String,
  val credentialHash: String,
  val sessionId: String,
  val sourceRevision: String,
  val verifiedAt: String,
  val authenticatedAt: String,
  val subscribedAt: String,
)

@Serializable
internal sealed interface BrokerFeedNotification {
  val schemaVersion: String
  val eventId: String
  val session: VerifiedBrokerSession
  val receivedAt: String

  @Serializable
  @SerialName("SessionReady")
  data class SessionReady(
    override val eventId: String,
    override val session: VerifiedBrokerSession,
    override val receivedAt: String,
    override val schemaVersion: String = BROKER_NOTIFICATION_VERSION,
  ) : BrokerFeedNotification

  @Serializable
  @SerialName("TradeUpdate")
  data class TradeUpdate(
    override val eventId: String,
    override val session: VerifiedBrokerSession,
    override val receivedAt: String,
    val frameJson: String,
    override val schemaVersion: String = BROKER_NOTIFICATION_VERSION,
  ) : BrokerFeedNotification
}

@Serializable
internal data class SignedBrokerNotification(
  val message: String,
  val signature: String,
  val schemaVersion: String,
)

internal fun brokerFeedSha256(value: String): String =
  MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).toHex()

internal fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

// This is the existing bayn.broker-identity.v2 canonical material, not a new routing identity.
internal fun brokerFeedIdentityHash(accountId: String): String =
  brokerFeedSha256(
    buildJsonObject {
      put("accountId", accountId)
      put("environment", "sandbox")
      put("provider", "alpaca")
      put("schemaVersion", "bayn.broker-identity.v2")
    }.toString(),
  )

internal fun signBrokerNotification(
  notification: BrokerFeedNotification,
  secret: String,
): SignedBrokerNotification {
  val message = brokerFeedJson.encodeToString(notification)
  require(message.length <= 262_144) { "broker notification exceeds the source limit" }
  val mac = Mac.getInstance("HmacSHA256")
  mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
  val signature = mac.doFinal("$BROKER_NOTIFICATION_VERSION\n$message".toByteArray(Charsets.UTF_8)).toHex()
  return SignedBrokerNotification(message, signature, "bayn.signed-broker-notification.v1")
}

private data class PendingTradeNotification(
  val identityHash: String,
  val delivery: BrokerDeliveryIdentity,
  val notification: SignedBrokerNotification,
  val marksReady: Boolean,
)

internal class VerifiedBrokerFeed(
  private val connection: BrokerFeedConnection,
  private val client: HttpClient,
  private val publish: suspend (String, BrokerDeliveryIdentity, SignedBrokerNotification) -> Unit,
  private val now: () -> Instant = Instant::now,
  private val newSessionId: () -> String = { UUID.randomUUID().toString() },
  private val onReady: () -> Unit = {},
  private val queueCapacity: Int = DEFAULT_BROKER_QUEUE_CAPACITY,
) {
  suspend fun collect() {
    connection.verifyAccount(client)
    val verifiedAt = now()
    val identityHash = brokerFeedIdentityHash(connection.accountId)
    val sessionId = newSessionId()
    var session: VerifiedBrokerSession? = null
    // Decouple WebSocket frame reading from serial Restate HTTP POSTs while preserving strict
    // per-session FIFO ordering and failing the session immediately if any durable publish fails.
    coroutineScope {
      val queue = OrderedBrokerQueue<PendingTradeNotification>(capacity = queueCapacity)
      val publisher =
        launch {
          while (true) {
            val next = queue.receiveOrNull() ?: break
            publish(next.identityHash, next.delivery, next.notification)
            if (next.marksReady) onReady()
          }
        }
      try {
        client.streamAlpacaTradeUpdates(
          streamUrl = connection.streamUrl,
          keyId = connection.keyId,
          secretKey = connection.secretKey,
          now = now,
          onReady = { subscription ->
            check(verifiedAt <= subscription.authenticatedAt && subscription.authenticatedAt <= subscription.subscribedAt) {
              "broker session clock regressed"
            }
            val proof =
              VerifiedBrokerSession(
                identityHash = identityHash,
                accountId = connection.accountId,
                environment = "sandbox",
                credentialHash = brokerFeedSha256(connection.keyId),
                sessionId = sessionId,
                sourceRevision = connection.sourceRevision,
                verifiedAt = brokerFeedTime.format(verifiedAt),
                authenticatedAt = brokerFeedTime.format(subscription.authenticatedAt),
                subscribedAt = brokerFeedTime.format(subscription.subscribedAt),
              )
            val eventId = brokerFeedSha256("$identityHash\n$sessionId\nready")
            session = proof
            queue.enqueue(
              PendingTradeNotification(
                identityHash = identityHash,
                delivery = brokerDeliveryIdentity(connection.sourceRevision, proof.credentialHash, sessionId, "notify", eventId),
                notification =
                  signBrokerNotification(
                    BrokerFeedNotification.SessionReady(
                      eventId = eventId,
                      session = proof,
                      receivedAt = brokerFeedTime.format(subscription.subscribedAt),
                    ),
                    connection.secretKey,
                  ),
                marksReady = true,
              ),
            )
          },
          onUpdate = { update ->
            val proof = checkNotNull(session) { "broker session proof was not published" }
            check(brokerFeedTime.format(update.receivedAt) >= proof.subscribedAt) { "broker receipt clock regressed" }
            val notification =
              BrokerFeedNotification.TradeUpdate(
                eventId = brokerFeedSha256("$identityHash\n${update.frameJson}"),
                session = proof,
                receivedAt = brokerFeedTime.format(update.receivedAt),
                frameJson = update.frameJson,
              )
            queue.enqueue(
              PendingTradeNotification(
                identityHash = identityHash,
                delivery =
                  brokerDeliveryIdentity(
                    connection.sourceRevision,
                    proof.credentialHash,
                    proof.sessionId,
                    "notify",
                    notification.eventId,
                  ),
                notification = signBrokerNotification(notification, connection.secretKey),
                marksReady = false,
              ),
            )
          },
        )
        queue.close()
        publisher.join()
        currentCoroutineContext().ensureActive()
      } catch (failure: Throwable) {
        publisher.cancel()
        throw failure
      }
    }
  }
}
