import RealDebridClient from 'real-debrid-api'
import Fuse from 'fuse.js'
import { isVideo } from './util/extension-util.js'
import PTT from './util/parse-torrent-title.js'
import { BadTokenError, AccessDeniedError } from './util/error-codes.js'
import { FILE_TYPES } from './util/file-types.js'
import { encode } from 'urlencode'

// Cache sederhana di memori selama 15 menit untuk mencegah timeout & rate limit (HTTP 429)
const CACHE_TTL_MS = 15 * 60 * 1000
const fileCache = new Map()
const inFlightRequests = new Map()

function getCacheKey(apiKey, fileType) {
    return `${apiKey}:${fileType.description}`
}

function pruneExpiredCache() {
    const now = Date.now()
    for (const [key, entry] of fileCache.entries()) {
        if (now - entry.timestamp >= CACHE_TTL_MS) {
            fileCache.delete(key)
        }
    }
}

async function searchFiles(fileType, apiKey, searchKey, threshold) {
    console.log("Search " + fileType.description + " with searchKey: " + searchKey)
    const files = await listAllFiles(fileType, apiKey, 1000)

    let results = []
    if (fileType == FILE_TYPES.TORRENTS) {
        results = files.map(result => toTorrent(result))
    } else if (fileType == FILE_TYPES.DOWNLOADS) {
        results = files.map(result => toDownload(result))
    }

    results.forEach(result => {
        result.fileType = fileType
    })

    if (!searchKey) {
        return results
    }

    const fuse = new Fuse(results, {
        keys: ['info.title'],
        threshold: threshold,
        minMatchCharLength: 2
    })

    const searchResults = fuse.search(searchKey)
    if (searchResults && searchResults.length) {
        return searchResults.map(searchResult => searchResult.item)
    } else {
        return []
    }
}

async function searchTorrents(apiKey, searchKey = null, threshold = 0.3) {
    return searchFiles(FILE_TYPES.TORRENTS, apiKey, searchKey, threshold)
}

async function searchDownloads(apiKey, searchKey = null, threshold = 0.3) {
    return searchFiles(FILE_TYPES.DOWNLOADS, apiKey, searchKey, threshold)
}

async function getTorrentDetails(apiKey, id) {
    const RD = new RealDebridClient(apiKey)
    return await RD.torrents.info(id)
        .then(resp => toTorrentDetails(apiKey, resp.data))
        .catch(err => handleError(err))
}

async function toTorrentDetails(apiKey, item) {
    const videos = (item.files || [])
        .filter(file => file.selected)
        .map((file, index) => ({
            file,
            hostUrl: item.links && item.links.at(index)
        }))
        .filter(({ file, hostUrl }) => isVideo(file.path) && hostUrl)
        .map(({ file, hostUrl }) => {
            const url = `${process.env.ADDON_URL}/resolve/RealDebrid/${apiKey}/${item.id}/${encode(hostUrl)}`
            return {
                id: `${item.id}:${file.id}`,
                name: file.path,
                url: url,
                size: file.bytes,
                created: new Date(item.added),
                info: PTT.parse(file.path)
            }
        })

    return {
        source: 'realdebrid',
        id: item.id,
        name: item.filename,
        type: 'other',
        hash: item.hash,
        info: PTT.parse(item.filename),
        size: item.bytes,
        created: new Date(item.added),
        videos: videos || []
    }
}

async function unrestrictUrl(apiKey, hostUrl, clientIp) {
    const options = getDefaultOptions(clientIp)
    const RD = new RealDebridClient(apiKey, options)
    return RD.unrestrict.link(hostUrl)
        .then(resp => resp.data.download)
        .catch(err => handleError(err))
}

function toTorrent(item) {
    return {
        source: 'realdebrid',
        id: item.id,
        name: item.filename,
        type: 'other',
        info: PTT.parse(item.filename),
        size: item.bytes,
        created: new Date(item.added),
    }
}

function toDownload(item) {
    return {
        source: 'realdebrid',
        id: item.id,
        url: item.download,
        name: item.filename,
        type: 'other',
        info: PTT.parse(item.filename),
        size: item.filesize,
        created: new Date(item.generated),
    }
}

// Tetap gunakan pagination 50 item per halaman khusus untuk katalog Discover di Stremio
async function listTorrents(apiKey, skip = 0) {
    const nextPage = Math.floor(skip / 50) + 1
    const RD = new RealDebridClient(apiKey)

    const torrents = await RD.torrents.get(null, nextPage, 50)
        .then(resp => resp.data || [])
        .catch(err => handleError(err))

    const metas = torrents.map(torrent => ({
        id: 'realdebrid:' + torrent.id,
        name: torrent.filename,
        type: 'other',
    }))

    return metas || []
}

// Mengambil SEMUA halaman (pagination penuh) khusus untuk pencarian
async function listAllFiles(fileType, apiKey, pageSize = 1000) {
    const cacheKey = getCacheKey(apiKey, fileType)
    const cached = fileCache.get(cacheKey)

    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        console.log(`[Cache HIT] ${fileType.description}: ${cached.data.length} items`)
        return cached.data
    }

    if (inFlightRequests.has(cacheKey)) {
        return inFlightRequests.get(cacheKey)
    }

    const fetchPromise = (async () => {
        const RD = new RealDebridClient(apiKey)
        let allFiles = []
        let rawFetchedCount = 0
        let currentPage = 1
        let finished = false

        while (!finished) {
            let resp
            if (fileType == FILE_TYPES.TORRENTS) {
                resp = await RD.torrents.get(null, currentPage, pageSize)
                    .catch(err => handleError(err))
            } else if (fileType == FILE_TYPES.DOWNLOADS) {
                resp = await RD.downloads.get(null, currentPage, pageSize)
                    .catch(err => handleError(err))
            }

            if (!resp || resp.status === 204 || !Array.isArray(resp.data) || resp.data.length === 0) {
                finished = true
                break
            }

            allFiles.push(...resp.data)
            rawFetchedCount += resp.data.length

            const totalCount = Number(resp.headers && resp.headers['x-total-count'])

            // Selesai jika item halaman ini < pageSize atau sudah mencapai X-Total-Count
            if (resp.data.length < pageSize || (Number.isFinite(totalCount) && totalCount > 0 && rawFetchedCount >= totalCount)) {
                finished = true
            } else {
                currentPage++
            }
        }

        // ignore the torrents returned by the downloads API
        if (fileType == FILE_TYPES.DOWNLOADS) {
            allFiles = allFiles.filter(f => f.host != 'real-debrid.com')
        }

        console.log(`[Cache MISS] Loaded ${allFiles.length} ${fileType.description} across ${currentPage} page(s)`)
        pruneExpiredCache()
        fileCache.set(cacheKey, { timestamp: Date.now(), data: allFiles })

        return allFiles
    })()

    inFlightRequests.set(cacheKey, fetchPromise)
    try {
        return await fetchPromise
    } finally {
        inFlightRequests.delete(cacheKey)
    }
}

function handleError(err) {
    console.log(err)
    const errData = err.response && err.response.data
    if (errData && errData.error_code === 8) {
        return Promise.reject(BadTokenError)
    }
    if (errData && accessDeniedError(errData)) {
        return Promise.reject(AccessDeniedError)
    }
    return Promise.reject(err)
}

function accessDeniedError(errData) {
    return [9, 20].includes(errData && errData.error_code)
}

function getDefaultOptions(ip) {
    return { ip }
}

export default { listTorrents, searchTorrents, getTorrentDetails, unrestrictUrl, searchDownloads }