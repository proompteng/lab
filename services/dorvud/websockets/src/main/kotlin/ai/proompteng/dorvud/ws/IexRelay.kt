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
import mu.KotlinLogging
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicInteger

/** One read-only observer of one upstream equity IEX session. No account or client commands. */
internal class IexRelay {
  companion object {
    val symbols: Set<String> =
      setOf("SPY", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "AMD", "INTC", "CSCO", "JPM", "BAC", "CVX")

    private val logger = KotlinLogging.logger {}
    private val primaryQuotes = setOf("AAPL", "AMZN", "GOOGL", "META", "MSFT", "NVDA", "QQQ")
    private val primaryBars =
      setOf(
        "AAPL",
        "AMD",
        "AMZN",
        "AVGO",
        "COHR",
        "CRDO",
        "GOOGL",
        "INTC",
        "IWM",
        "LITE",
        "META",
        "MRVL",
        "MSFT",
        "MU",
        "NFLX",
        "NVDA",
        "QQQ",
        "SMH",
        "SNDK",
        "SPY",
        "TSLA",
        "WDC",
      )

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
    private val ticker = Regex("[A-Z0-9][A-Z0-9.\\-]{0,19}")
  }

  private var server: ApplicationEngine? = null
  private val lock = Any()
  private var primary: ByteArray? = null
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
    val diagnostic: Boolean,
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
      Subscriber(acknowledgement ?: return null, job, diagnostic = primary != null).also { subscriber = it }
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
        primary = null
        subscriber.also { subscriber = null }
      }
    prior?.revoke()
  }

  /** Called in the upstream reader's original order, before any Kafka mapping or filtering. */
  fun offer(
    frame: Frame,
    elements: JsonElement,
    pending: Boolean = false,
  ) {
    try {
      require((frame is Frame.Text || frame is Frame.Binary) && frame.fin && frame.data.size <= MAX_BYTES)
      val records = elements as JsonArray
      require(records.isNotEmpty())
      val first = records.first() as JsonObject
      val kind = first.string("T")
      if (kind == "subscription" || kind == "error" && pending && first["code"] == JsonPrimitive(405)) {
        require(records.size == 1)
        val raw = frame.data.copyOf()
        require(Json.parseToJsonElement(raw.decodeToString(throwOnInvalidSequence = true)) == records)
        parser.createParser(raw).use {
          require(it.nextToken() == JsonToken.START_ARRAY)
          it.skipChildren()
          require(it.nextToken() == null)
        }
        if (kind == "error") {
          require(first.keys == setOf("T", "code", "msg"))
          first.string("msg")
          // A rejected addition preserves existing subscriptions. Never forward the error.
          val fullRelayPreserved: Boolean
          val available: Boolean
          synchronized(lock) {
            if (acknowledgement != null && primary == null) {
              fullRelayPreserved = true
              available = true
            } else {
              fullRelayPreserved = false
              require(acknowledgement == null)
              acknowledgement = primary
              available = primary != null
            }
          }
          if (fullRelayPreserved) {
            logger.warn { "IEX relay supplemental_code=405 full_relay_preserved=true" }
          } else {
            logger.warn {
              "IEX relay supplemental_code=405 diagnostic_quotes=${if (available) 6 else 0} diagnostic_trades=${if (available) 1 else 0}"
            }
          }
        } else {
          val complete = coverage(first)
          if (!complete || synchronized(lock) { primary != null }) disconnected()
          synchronized(lock) {
            if (complete) acknowledgement = raw else primary = raw
          }
        }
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
      val payload = filter(frame.data, records, target.diagnostic) ?: return
      if (!target.enqueue(payload)) detach(target)
    } catch (_: Exception) {
      // Never echo an upstream frame or let a relay failure stop primary ingestion.
      disconnected()
    }
  }

  private fun JsonObject.string(key: String): String = (get(key) as JsonPrimitive).also { require(it.isString) }.content

  // Only a complete ACK or the exact pre-existing primary plan can be retained.
  private fun coverage(ack: JsonObject): Boolean {
    require(ack.keys.containsAll(channels))
    val plan = mutableMapOf<String, Set<String>>()
    for ((key, value) in ack) {
      if (key == "T") continue
      require(key in channels || key in extraChannels)
      val names = mutableSetOf<String>()
      for (entry in value as JsonArray) {
        require(
          entry is JsonPrimitive && entry.isString && ticker.matches(entry.content) && names.add(entry.content),
        )
      }
      if (key in extraChannels && key != "bars") require(names.isEmpty())
      plan[key] = names
    }
    val quotes = plan.getValue("quotes")
    val trades = plan.getValue("trades")
    val bars = plan["bars"].orEmpty()
    val count =
      plan.values
        .flatten()
        .toSet()
        .size
    require(count <= 30)
    val complete = channels.all { plan.getValue(it).containsAll(symbols) }
    if (!complete) {
      require(bars == primaryBars && quotes == primaryQuotes && trades == setOf("NVDA"))
      require(plan["corrections"] == trades && plan["cancelErrors"] == trades)
      require(plan.getValue("statuses").isEmpty() && plan.getValue("lulds").isEmpty())
    }
    logger.info {
      "IEX relay ack unique=$count bars=${bars.size} trades=${trades.size} quotes=${quotes.size} full=$complete " +
        "statuses=${plan.getValue("statuses").size} lulds=${plan.getValue("lulds").size} " +
        "corrections=${plan.getValue("corrections").size} cancelErrors=${plan.getValue("cancelErrors").size}"
    }
    return complete
  }

  // Confirm the raw slice belongs to the parsed symbol and type before it can leave the process.
  private fun JsonParser.selected(
    record: JsonObject,
    diagnostic: Boolean,
  ): Boolean {
    val tag = record.string("T")
    val symbol = record.string("S")
    require(symbol.isNotEmpty() && (tag in fields || tag in skipped))
    val admitted =
      !diagnostic ||
        when (tag) {
          "q" -> symbol in primaryQuotes
          "t", "c", "x" -> symbol == "NVDA"
          else -> false
        }
    val allowed = if (admitted && symbol in symbols) fields[tag] else null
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
    diagnostic: Boolean,
  ): ByteArray? {
    var out: ByteArrayOutputStream? = null
    parser.createParser(data).use { stream ->
      require(stream.nextToken() == JsonToken.START_ARRAY)
      for (item in records) {
        require(stream.nextToken() == JsonToken.START_OBJECT)
        val start = stream.currentTokenLocation().byteOffset.toInt()
        if (!stream.selected(item as JsonObject, diagnostic)) continue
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
