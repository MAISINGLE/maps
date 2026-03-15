const http = require("http")
const fs = require("fs/promises")
const path = require("path")
const { randomUUID } = require("crypto")

const PORT = Number(process.env.PORT || 3000)
const HOST = process.env.HOST || "0.0.0.0"
const ROOT_DIR = __dirname
const PUBLIC_DIR = path.join(ROOT_DIR, "public")
const DATA_DIR = path.join(ROOT_DIR, "data")
const STORE_PATH = path.join(DATA_DIR, "store.json")

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8"
}

const NEARBY_FILTERS = {
  restaurants: '[amenity~"restaurant|cafe|fast_food|bar"]',
  stores: '[shop~"supermarket|convenience|mall|bakery|greengrocer"]',
  hospitals: '[amenity~"hospital|clinic|pharmacy|doctors"]',
  parks: '[leisure~"park|garden|nature_reserve"]'
}

let writeQueue = Promise.resolve()

startServer().catch((error) => {
  console.error("Server startup failed:", error)
  process.exit(1)
})

async function startServer() {
  await fs.mkdir(DATA_DIR, { recursive: true })
  await ensureStore()

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)

      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url)
        return
      }

      await serveStaticFile(res, url.pathname)
    } catch (error) {
      const statusCode = error?.statusCode || 500
      const message = statusCode >= 500 ? "Internal server error." : error.message
      console.error("Unhandled request error:", error)
      sendJson(res, statusCode, { error: message })
    }
  })

  server.listen(PORT, HOST, () => {
    console.log(`Live Location Tracker running at http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`)
  })
}

async function handleApi(req, res, url) {
  const clientId = getClientId(req)

  if (req.method === "GET" && url.pathname === "/api/health") {
    sendJson(res, 200, { ok: true })
    return
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    const store = await readStore()
    const client = ensureClient(store, clientId)
    sendJson(res, 200, {
      clientId,
      markers: client.markers,
      route: client.route
    })
    return
  }

  if (req.method === "POST" && url.pathname === "/api/markers") {
    const payload = await readJsonBody(req)
    const marker = normalizeMarker(payload, randomUUID())

    const created = await mutateStore((store) => {
      const client = ensureClient(store, clientId)
      client.markers.push(marker)
      return marker
    })

    sendJson(res, 201, created)
    return
  }

  if (req.method === "PUT" && url.pathname.startsWith("/api/markers/")) {
    const markerId = getIdFromPath(url.pathname, "/api/markers/")
    const payload = await readJsonBody(req)

    const updated = await mutateStore((store) => {
      const client = ensureClient(store, clientId)
      const existing = client.markers.find((marker) => marker.id === markerId)
      if (!existing) {
        return null
      }

      const normalized = normalizeMarker({ ...existing, ...payload }, markerId)
      Object.assign(existing, normalized)
      return existing
    })

    if (!updated) {
      sendJson(res, 404, { error: "Marker not found." })
      return
    }

    sendJson(res, 200, updated)
    return
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/markers/")) {
    const markerId = getIdFromPath(url.pathname, "/api/markers/")

    const removed = await mutateStore((store) => {
      const client = ensureClient(store, clientId)
      const previousLength = client.markers.length
      client.markers = client.markers.filter((marker) => marker.id !== markerId)
      return client.markers.length !== previousLength
    })

    if (!removed) {
      sendJson(res, 404, { error: "Marker not found." })
      return
    }

    sendJson(res, 200, { ok: true })
    return
  }

  if (req.method === "PUT" && url.pathname === "/api/route") {
    const payload = await readJsonBody(req)
    const route = normalizeRoute(payload.route)

    await mutateStore((store) => {
      const client = ensureClient(store, clientId)
      client.route = route
      return client.route
    })

    sendJson(res, 200, { ok: true, points: route.length })
    return
  }

  if (req.method === "DELETE" && url.pathname === "/api/route") {
    await mutateStore((store) => {
      const client = ensureClient(store, clientId)
      client.route = []
      return true
    })

    sendJson(res, 200, { ok: true })
    return
  }

  if (req.method === "GET" && url.pathname === "/api/search") {
    const query = (url.searchParams.get("q") || "").trim()
    if (!query) {
      sendJson(res, 400, { error: "Missing search query." })
      return
    }

    const results = await fetchJson(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(query)}`,
      {
        headers: {
          "Accept-Language": "en",
          "User-Agent": "live-location-tracker/1.0"
        }
      }
    )

    sendJson(res, 200, {
      results: results.map((item) => ({
        name: item.display_name,
        lat: Number(item.lat),
        lng: Number(item.lon)
      }))
    })
    return
  }

  if (req.method === "GET" && url.pathname === "/api/nearby") {
    const lat = Number(url.searchParams.get("lat"))
    const lng = Number(url.searchParams.get("lng"))
    const category = url.searchParams.get("category") || "restaurants"
    const filter = NEARBY_FILTERS[category]

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      sendJson(res, 400, { error: "Nearby search requires valid lat/lng coordinates." })
      return
    }

    if (!filter) {
      sendJson(res, 400, { error: "Unsupported nearby category." })
      return
    }

    const overpassQuery =
      `[out:json][timeout:25];` +
      `(` +
      `node(around:1800,${lat},${lng})${filter};` +
      `way(around:1800,${lat},${lng})${filter};` +
      `relation(around:1800,${lat},${lng})${filter};` +
      `);` +
      `out center 18;`

    const results = await fetchJson("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=UTF-8",
        "User-Agent": "live-location-tracker/1.0"
      },
      body: overpassQuery
    })

    const places = (results.elements || [])
      .map((item) => {
        const itemLat = Number(item.lat || item.center?.lat)
        const itemLng = Number(item.lon || item.center?.lon)

        if (!Number.isFinite(itemLat) || !Number.isFinite(itemLng)) {
          return null
        }

        return {
          id: String(item.id),
          name: item.tags?.name || "Unnamed place",
          lat: itemLat,
          lng: itemLng,
          type: item.tags?.amenity || item.tags?.shop || item.tags?.leisure || "place"
        }
      })
      .filter(Boolean)

    sendJson(res, 200, { places })
    return
  }

  sendJson(res, 404, { error: "Not found." })
}

async function serveStaticFile(res, pathname) {
  const safeRelativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  const decodedPath = decodeURIComponent(safeRelativePath)
  const filePath = path.normalize(path.join(PUBLIC_DIR, decodedPath))

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden")
    return
  }

  try {
    const fileBuffer = await fs.readFile(filePath)
    const extension = path.extname(filePath)
    sendBuffer(res, 200, fileBuffer, MIME_TYPES[extension] || "application/octet-stream")
  } catch (error) {
    if (error.code === "ENOENT") {
      sendText(res, 404, "Not found")
      return
    }

    throw error
  }
}

async function ensureStore() {
  try {
    await fs.access(STORE_PATH)
  } catch {
    await fs.writeFile(STORE_PATH, JSON.stringify({ clients: {} }, null, 2))
  }
}

async function readStore() {
  const raw = await fs.readFile(STORE_PATH, "utf8")
  const parsed = JSON.parse(raw)
  if (!parsed.clients || typeof parsed.clients !== "object") {
    parsed.clients = {}
  }
  return parsed
}

function ensureClient(store, clientId) {
  if (!store.clients[clientId]) {
    store.clients[clientId] = {
      markers: [],
      route: []
    }
  }

  return store.clients[clientId]
}

function mutateStore(mutator) {
  writeQueue = writeQueue.catch(() => undefined).then(async () => {
    const store = await readStore()
    const result = await mutator(store)
    await fs.writeFile(STORE_PATH, JSON.stringify(store, null, 2))
    return result
  })

  return writeQueue
}

function getClientId(req) {
  const headerValue = String(req.headers["x-client-id"] || "").trim()
  if (/^[a-zA-Z0-9_-]{8,120}$/.test(headerValue)) {
    return headerValue
  }

  return "public-" + randomUUID()
}

function getIdFromPath(pathname, prefix) {
  return decodeURIComponent(pathname.slice(prefix.length))
}

async function readJsonBody(req) {
  const chunks = []

  for await (const chunk of req) {
    chunks.push(chunk)
  }

  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw) {
    return {}
  }

  try {
    return JSON.parse(raw)
  } catch {
    throw createHttpError(400, "Invalid JSON body.")
  }
}

function normalizeMarker(payload, id) {
  const lat = Number(payload.lat)
  const lng = Number(payload.lng)
  const label = String(payload.label || "").trim()
  const description = String(payload.description || "").trim()

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw createHttpError(400, "Marker requires valid lat/lng coordinates.")
  }

  return {
    id,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    label: label.slice(0, 80) || "Pinned location",
    description: description.slice(0, 240),
    updatedAt: new Date().toISOString()
  }
}

function normalizeRoute(route) {
  if (!Array.isArray(route)) {
    throw createHttpError(400, "Route must be an array of coordinates.")
  }

  return route.slice(0, 5000).map((point) => {
    const lat = Number(point.lat)
    const lng = Number(point.lng)
    const timestamp = point.timestamp ? new Date(point.timestamp).toISOString() : new Date().toISOString()

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw createHttpError(400, "Each route point requires valid lat/lng coordinates.")
    }

    return {
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      timestamp
    }
  })
}

async function fetchJson(url, options) {
  const response = await fetch(url, options)
  if (!response.ok) {
    const message = await response.text()
    throw createHttpError(response.status, message || "Upstream request failed.")
  }

  return response.json()
}

function createHttpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function sendJson(res, statusCode, payload) {
  sendBuffer(res, statusCode, Buffer.from(JSON.stringify(payload)), "application/json; charset=utf-8")
}

function sendText(res, statusCode, message) {
  sendBuffer(res, statusCode, Buffer.from(message), "text/plain; charset=utf-8")
}

function sendBuffer(res, statusCode, buffer, contentType) {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Length": buffer.length,
    "Content-Type": contentType
  })
  res.end(buffer)
}

process.on("unhandledRejection", (error) => {
  const statusCode = error?.statusCode || 500
  console.error("Unhandled rejection:", error)
  if (statusCode >= 500) {
    process.exitCode = 1
  }
})
