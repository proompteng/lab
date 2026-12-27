package ai.proompteng.dorvud.ws

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonParser
import com.fasterxml.jackson.core.JsonToken
import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.routing.routing
import io.ktor.server.websocket.DefaultWebSocketServerSession
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.CloseReason
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicInteger

/** One read-only observer of one upstream equity IEX session. No account or client commands. */
internal class IexRelay {
  companion object {
    val symbols: Set<String> =
      setOf("SPY", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "AMD", "INTC", "CSCO", "JPM", "BAC", "WMT", "XOM", "CVX")

    private const val MAX_BYTES = 2 * 1024 * 1024
    private val channels = setOf("quotes", "trades", "statuses", "lulds", "corrections", "cancelErrors")
    private val extraChannels = setOf("bars", "updatedBars", "dailyBars", "imbalances")
    private val fields =
      mapOf(
        "q" to setOf("ax", "ap", "as", "bx", "bp", "bs", "c"),
        "t" to setOf("x", "i", "p", "s", "c"),
        "s" to setOf("sc", "sm", "rc", "rm"),
        "l" to setOf("u", "d", "i"),
        "c" to setOf("x", "oi", "op", "os", "oc", "ci", "cp", "cs", "cc"),
        "x" to setOf("x", "i", "p", "s", "c", "a"),
      ).mapValues { (_, keys) -> keys + setOf("T", "S", "t", "z") }
    private val skipped = setOf("b", "d", "u", "i")
    private val parser = JsonFactory().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
    private val ticker = Regex("[A-Z0-9][A-Z0-9.\\-]{0,19}|\\*")
  }

  private var server: ApplicationEngine? = null
  private val lock = Any()
  private var acknowledgement: ByteArray? = null
  private var subscriber: Subscriber? = null

  fun start() {
    check(server == null)
    server = embeddedServer(CIO, port = 8098) { routes(this) }.start(wait = false)
  }

  fun stop() {
    disconnected()
    server?.stop(250, 1000)
    server = null
  }

  internal fun routes(app: Application) {
    app.install(WebSockets) { maxFrameSize = 1024 }
    app.routing { webSocket("/iex") { relay() } }
  }

  // Only the session owns the writer. Account for bytes until flush returns.
  internal class Subscriber(
    val ack: ByteArray,
    private val job: Job,
  ) {
    val pending = Channel<ByteArray>(256)
    private val bytes = AtomicInteger()

    fun enqueue(payload: ByteArray): Boolean = bytes.addAndGet(payload.size) <= 4 * 1024 * 1024 && pending.trySend(payload).isSuccess

    fun written(size: Int) {
      bytes.addAndGet(-size)
    }

    fun revoke() {
      pending.cancel()
      job.cancel()
    }
  }

  internal fun attach(job: Job): Subscriber? =
    synchronized(lock) {
      if (subscriber != null) return null
      Subscriber(acknowledgement ?: return null, job).also { subscriber = it }
    }

  private fun detach(client: Subscriber) {
    synchronized(lock) {
      if (subscriber === client) subscriber = null
    }
    client.revoke()
  }

  private suspend fun DefaultWebSocketServerSession.relay() =
    coroutineScope {
      val client = attach(currentCoroutineContext().job)
      if (client == null) {
        close(CloseReason(CloseReason.Codes.TRY_AGAIN_LATER, "unavailable"))
        return@coroutineScope
      }
      try {
        val writer =
          launch {
            send(Frame.Text(true, client.ack))
            flush()
            for (payload in client.pending) {
              send(Frame.Text(true, payload))
              flush()
              client.written(payload.size)
            }
          }
        // No requests are valid on this dedicated server. A request or disconnect ends the subscription.
        try {
          incoming.receiveCatching()
        } finally {
          writer.cancel()
        }
      } finally {
        detach(client)
      }
      Unit
    }

  fun disconnected() {
    val prior =
      synchronized(lock) {
        acknowledgement = null
        subscriber.also { subscriber = null }
      }
    prior?.revoke()
  }

  /** Called in the upstream reader's original order, before any Kafka mapping or filtering. */
  fun offer(
    frame: Frame,
    elements: JsonElement,
  ) {
    try {
      require((frame is Frame.Text || frame is Frame.Binary) && frame.fin && frame.data.size <= MAX_BYTES)
      val records = elements as JsonArray
      require(records.isNotEmpty())
      val first = records.first() as JsonObject
      if (first.string("T") == "subscription") {
        require(records.size == 1 && complete(first))
        val raw = frame.data.copyOf()
        require(Json.parseToJsonElement(raw.decodeToString(throwOnInvalidSequence = true)) == records)
        parser.createParser(raw).use {
          require(it.nextToken() == JsonToken.START_ARRAY)
          it.skipChildren()
          require(it.nextToken() == null)
        }
        synchronized(lock) { acknowledgement = raw }
        return
      }
      val target = synchronized(lock) { subscriber }
      if (target == null) {
        // Invalid controls revoke the retained ACK even without an attached reader.
        for (item in records) {
          val tag = (item as JsonObject).string("T")
          require(tag in fields || tag in skipped)
          require(item.string("S").isNotEmpty())
        }
        return
      }
      val payload = filter(frame.data, records) ?: return
      if (!target.enqueue(payload)) detach(target)
    } catch (_: Exception) {
      // Never echo an upstream frame or let a relay failure stop primary ingestion.
      disconnected()
    }
  }

  private fun JsonObject.string(key: String): String = (get(key) as JsonPrimitive).also { require(it.isString) }.content

  private fun complete(ack: JsonObject): Boolean {
    if (!ack.keys.containsAll(channels)) return false
    for ((key, value) in ack) {
      if (key == "T") continue
      if (key !in channels && key !in extraChannels) return false
      val names = mutableSetOf<String>()
      for (entry in value as JsonArray) {
        if (entry !is JsonPrimitive || !entry.isString || !ticker.matches(entry.content) || !names.add(entry.content)) return false
      }
      if (key in channels && !names.containsAll(symbols)) return false
    }
    return true
  }

  // Confirm the raw slice belongs to the parsed symbol and type before it can leave the process.
  private fun JsonParser.selected(record: JsonObject): Boolean {
    val tag = record.string("T")
    val symbol = record.string("S")
    require(symbol.isNotEmpty() && (tag in fields || tag in skipped))
    val allowed = if (symbol in symbols) fields[tag] else null
    var identity = 0
    while (nextToken() != JsonToken.END_OBJECT) {
      require(currentToken() == JsonToken.FIELD_NAME)
      val key = currentName()
      val token = nextToken()
      when {
        key == "T" || key == "S" -> {
          require(token == JsonToken.VALUE_STRING && text == record.string(key))
          identity++
        }
        allowed == null -> skipChildren()
        key !in allowed -> error("unexpected field")
        token == JsonToken.START_ARRAY -> {
          require(key == "c" || key == "cc" || key == "oc")
          while (nextToken() != JsonToken.END_ARRAY) require(currentToken() == JsonToken.VALUE_STRING)
        }
        else -> require(token.isScalarValue)
      }
    }
    require(identity == 2)
    return allowed != null
  }

  // Retain the exact UTF-8 bytes of each selected object, including its price tokens.
  private fun filter(
    data: ByteArray,
    records: JsonArray,
  ): ByteArray? {
    var out: ByteArrayOutputStream? = null
    parser.createParser(data).use { stream ->
      require(stream.nextToken() == JsonToken.START_ARRAY)
      for (item in records) {
        require(stream.nextToken() == JsonToken.START_OBJECT)
        val start = stream.currentTokenLocation().byteOffset.toInt()
        if (!stream.selected(item as JsonObject)) continue
        val end = stream.currentTokenLocation().byteOffset.toInt() + 1
        if (out == null) out = ByteArrayOutputStream(data.size)
        out.write(if (out.size() == 0) '['.code else ','.code)
        out.write(data, start, end - start)
      }
      require(stream.nextToken() == JsonToken.END_ARRAY && stream.nextToken() == null)
    }
    val result = out ?: return null
    result.write(']'.code)
    return result.toByteArray()
  }
}
