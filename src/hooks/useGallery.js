import { useState, useEffect, useRef, useMemo } from 'react'
import {
  doc, collection, onSnapshot, arrayUnion, runTransaction, writeBatch, Bytes,
} from 'firebase/firestore'
import { ref, deleteObject } from 'firebase/storage'
import { GALLERY } from 'nook-core/paths'
import { db, storage } from '../firebase'
import { notifyFailure } from './useToasts'
import { useSyncStatus } from './useSyncStatus'

const GAL_REF = doc(db, ...GALLERY)
// The image bytes, one document per photo, keyed by the same id as the
// photo's entry in GAL_REF. They used to live in Firebase Storage, which
// needs the paid plan; Firestore's free tier holds 1 GiB. Not in
// nook-core/paths yet because that is pinned at v1 — the display's
// useGallery and firestore.rules name the same collection, keep them in step.
const PHOTOS_COL   = collection(db, 'galleryPhotos')
const MAX_EDGE     = 2000
const QUALITIES    = [0.85, 0.75, 0.65]
// Firestore caps a document at 1 MiB (firestore.rules allows 1,000,000 bytes
// of image); stay under that with room for the other fields.
const MAX_BYTES    = 900 * 1024

// Decode with the browser, honouring EXIF rotation. A file the browser cannot
// decode (HEIC on Chrome, a renamed PDF) rejects here, which is the point:
// the display runs in a browser too and could not show it either.
async function decode(file) {
  if ('createImageBitmap' in window) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' })
    } catch { /* fall through to <img>, which older Safari handles better */ }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
}

function draw(source, maxEdge) {
  const srcW  = source.naturalWidth || source.width
  const srcH  = source.naturalHeight || source.height
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH))
  const canvas = document.createElement('canvas')
  canvas.width  = Math.max(1, Math.round(srcW * scale))
  canvas.height = Math.max(1, Math.round(srcH * scale))
  const ctx = canvas.getContext('2d')
  // JPEG has no alpha; without this a transparent PNG comes out black.
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

// Shrinks until the JPEG fits in one Firestore document: lower quality first,
// then smaller dimensions. A 12 MP phone photo normally fits on the first try.
async function toJpeg(file) {
  let source
  try {
    source = await decode(file)
  } catch {
    throw new Error('This photo format is not supported')
  }
  try {
    let edge = MAX_EDGE
    for (let attempt = 0; attempt < 4; attempt++) {
      const canvas = draw(source, edge)
      for (const q of QUALITIES) {
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', q))
        if (!blob) throw new Error('Could not process this photo')
        if (blob.size <= MAX_BYTES) return blob
      }
      edge = Math.round(edge * 0.75)
    }
    throw new Error('This photo is too large to store')
  } finally {
    source.close?.()
  }
}

export function useGallery() {
  const [list, setList]             = useState([])
  const [urls, setUrls]             = useState({}) // photo id -> blob: URL
  const [uploading, setUploading]   = useState(false)
  const [progress, setProgress]     = useState(0)
  const [lastUpload, setLastUpload] = useState(null)
  const [error, setError]           = useState(null)
  const photosRef = useRef([])
  const urlMap    = useRef(new Map())
  const { status, track, during } = useSyncStatus()

  useEffect(() => {
    return onSnapshot(GAL_REF, { includeMetadataChanges: true }, snap => {
      track(snap)
      const next = snap.data()?.photos || []
      photosRef.current = next
      setList(next)
      setError(null)
    }, err => { console.error(err); setError(err.message) })
  }, [track])

  // Image bytes become blob: URLs, made once per photo and revoked when the
  // photo is gone, so the <img> tags get short URLs instead of megabytes of
  // data: URL text.
  useEffect(() => {
    const map = urlMap.current
    const unsub = onSnapshot(PHOTOS_COL, snap => {
      const seen = new Set()
      snap.forEach(d => {
        seen.add(d.id)
        if (map.has(d.id)) return
        const image = d.data().image
        if (!(image instanceof Bytes)) return
        map.set(d.id, URL.createObjectURL(new Blob([image.toUint8Array()], { type: 'image/jpeg' })))
      })
      for (const [id, url] of map) {
        if (!seen.has(id)) { URL.revokeObjectURL(url); map.delete(id) }
      }
      setUrls(Object.fromEntries(map))
    }, err => { console.error(err); setError(err.message) })
    return () => {
      unsub()
      map.forEach(url => URL.revokeObjectURL(url))
      map.clear()
    }
  }, [])

  // Photos uploaded before the move still carry a Storage `url`; newer ones
  // get theirs from Firestore. An entry with neither yet (its bytes still on
  // the way) is left out rather than shown as a broken image.
  const photos = useMemo(
    () => list.map(p => ({ ...p, url: urls[p.id] || p.url })).filter(p => p.url),
    [list, urls],
  )

  /**
   * Resolves { total, uploaded, failed, failures: [{ name, reason }] }.
   * Never rejects, and `uploading` is always cleared.
   */
  const upload = async (files) => {
    const fileArray = Array.from(files || [])
    if (!fileArray.length) return null

    setUploading(true)
    setProgress(0)
    setLastUpload(null)

    const fractions = fileArray.map(() => 0)
    const report = (i, f) => {
      fractions[i] = f
      setProgress(Math.round(fractions.reduce((a, b) => a + b, 0) / fractions.length * 100))
    }

    const uploadOne = async (file, i) => {
      try {
        if (!navigator.onLine) throw new Error('No connection')
        const blob  = await toJpeg(file)
        report(i, 0.5)
        const image = Bytes.fromUint8Array(new Uint8Array(await blob.arrayBuffer()))
        const id    = crypto.randomUUID()
        const now   = Date.now()
        // One atomic write: the bytes and the list entry land together or not
        // at all, so a failure can't leave an orphan or a broken entry.
        // merge + arrayUnion appends without reading the array, and creates
        // the list document on a fresh project.
        const batch = writeBatch(db)
        batch.set(doc(PHOTOS_COL, id), { image, uploadedAt: now })
        batch.set(GAL_REF, {
          photos: arrayUnion({ id, label: '', uploadedAt: now }),
        }, { merge: true })
        await batch.commit()
      } finally {
        report(i, 1)
      }
    }

    // Two at a time: decoding a dozen 12 MP photos at once can get a phone
    // tab killed. Still one promise per file, so one failure stops nothing.
    const lanes = [Promise.resolve(), Promise.resolve()]
    const jobs = fileArray.map((file, i) => {
      const run  = () => uploadOne(file, i)
      const lane = i % lanes.length
      return (lanes[lane] = lanes[lane].then(run, run))
    })

    try {
      const settled  = await Promise.allSettled(jobs)
      const failures = settled
        .map((r, i) => (r.status === 'rejected'
          ? { name: fileArray[i].name, reason: r.reason?.message || 'Upload failed' }
          : null))
        .filter(Boolean)
      failures.forEach(f => console.error('Gallery upload failed:', f.name, f.reason))
      const result = {
        total: fileArray.length,
        uploaded: fileArray.length - failures.length,
        failed: failures.length,
        failures,
      }
      setLastUpload(result)
      return result
    } finally {
      setUploading(false)
      setProgress(0)
    }
  }

  const clearLastUpload = () => setLastUpload(null)

  // `also` adds writes to the same transaction (deleting a photo's bytes).
  const mutate = (change, failMsg, also) => {
    setList(prev => change(prev))
    return during(runTransaction(db, async txn => {
      const snap = await txn.get(GAL_REF)
      txn.set(GAL_REF, { photos: change(snap.data()?.photos || []) }, { merge: true })
      also?.(txn)
    })).then(() => true, err => {
      setList(photosRef.current)
      return notifyFailure(failMsg, err)
    })
  }

  const remove = async (photo) => {
    // Only photos from before the move have a file in Storage.
    const legacy = photosRef.current.find(p => p.id === photo.id)?.url
    const ok = await mutate(
      list => list.filter(p => p.id !== photo.id),
      'Could not remove the photo.',
      txn => txn.delete(doc(PHOTOS_COL, photo.id)),
    )
    if (ok && legacy) {
      try {
        await deleteObject(ref(storage, `gallery/${photo.id}`))
      } catch { /* already deleted, not found, or Storage unavailable */ }
    }
    return ok
  }

  const reorder = (from, to) => {
    // `from` indexes the list this hook returns, which can skip entries whose
    // bytes haven't arrived, so look the photo up there and move it by id:
    // the server's list may not line up with this phone's either.
    const moved = photos[from]
    if (!moved) return Promise.resolve(false)
    return mutate(list => {
      const idx = list.findIndex(p => p.id === moved.id)
      if (idx === -1) return list
      const arr = [...list]
      const [item] = arr.splice(idx, 1)
      arr.splice(Math.min(to, arr.length), 0, item)
      return arr
    }, 'Could not reorder photos.')
  }

  return { photos, upload, remove, reorder, uploading, progress, lastUpload, clearLastUpload, status, error }
}
