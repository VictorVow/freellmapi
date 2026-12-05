# Plan: Google AI Studio image generation (`gemini-2.5-flash-image`)

Upstream issue: https://github.com/tashfeenahmed/freellmapi/issues/2264

**Status: implemented, txt2img + img2img editing.** Adapter + tests +
discovery marker + docs row all landed; `tsc` clean, eslint clean. Editing
(source images as `inlineData` parts ahead of the prompt, up to three inputs,
via the `image` field that #2267 added to `/v1/images/generations`) folds in
the approach Claven07 proposed in PR #2319, on top of this branch's decoder
validation, MIME-mismatch check and `blockReason` handling. Aspect ratios map
the requested size to the nearest supported ratio inside a 5% tolerance
(refused 400 beyond it), rather than the original plan's exact-size table.
Deviations from the plan below: the model allowlist is the single verified
route `gemini-2.5-flash-image` (house rule — untested ids 400 before any
call), and the discovery marker is the standalone `image` token. Google's
current docs steer new work at the Interactions API (`/v1beta/interactions`),
but the audio case's host/auth/inlineData pattern on `:generateContent` is
what this case mirrors; `responseModalities: ['TEXT', 'IMAGE']` is the
documented set for image output.

**Live check (2026-12-03, real AI Studio key): every Google image model returns
429 with `free_tier` `limit: 0` — image generation is paid-only at Google now.**
`gemini-2.5-flash-image`, `gemini-3.1-flash-image(-preview)`,
`gemini-3.1-flash-lite-image`, `gemini-3-pro-image(-preview)`,
`nano-banana-pro-preview`, `gemini-nano-banana-2.1` — all advertised by
`/v1beta/models`, all rejected on quota, not auth or schema. Reported on
#2264. The adapter stays valid (the endpoint shape is verified up to the quota
gate) but a genuinely-free catalog has no google image row to ship until
Google restores a free quota; PR on hold unless the maintainer wants it.

Scope of this branch: one model, one request shape, txt2img and editing. The
original plan deferred editing to a follow-up because it needed new API
surface; #2267 has since landed that surface (`image` on generations), so
editing is in scope here after all.

## What already exists

- `google` is in `MEDIA_PLATFORMS` (catalog-sync will accept `google` media rows).
- `callSpeechProvider` + `callTranscriptionProvider` have `case 'google'`
  hitting `generativelanguage.googleapis.com/v1beta` with `x-goog-api-key` —
  the host, auth header and `candidates[].content.parts[].inlineData`
  extraction pattern are all established in this file.
- `callImageProvider` (`server/src/services/media.ts`) has **no `google` case** —
  the only missing piece for txt2img. It falls through to the default
  `no image adapter for platform 'google'` 500.
- Free catalog ships zero `google` image rows — catalog authoring is the
  maintainer's job after merge (same as every other adapter PR: no model
  seeds in the binary).

## Upstream request shape (verified against Google docs)

```
POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
x-goog-api-key: <key>
Content-Type: application/json

{
  "contents": [{ "parts": [{ "text": "<prompt>" }] }],
  "generationConfig": { "responseModalities": ["IMAGE"] }
}
```

Response: `candidates[0].content.parts[]` where one part is
`inlineData: { mimeType: "image/png", data: "<b64>" }` (plus optional text parts
the model may emit alongside — ignore them).

## Implementation (minimal)

### 1. `server/src/services/media.ts` — `case 'google'` in `callImageProvider`

Modelled on the audio case + the blaze/electronhub validation pattern:

- Allowlist: `gemini-2.5-flash-image` only (the tested free route — catalog
  rows beyond that fail fast 400 before any upstream call, matching the
  blaze/novai precedent).
- Reject `p.n != null && p.n !== 1` — generateContent returns one candidate set
  per call. (Could loop n>1 in a follow-up; refuse honestly for now.)
- `size`: Gemini takes `aspectRatio` in `imageConfig`, not WxH. Map the common
  OpenAI sizes (`1024x1024`→"1:1", `1792x1024`→"16:9", `1024x1792`→"9:16");
  unmapped non-default sizes → 400, matching house style ("options the free
  configuration cannot honor are refused with a 400 before any call").
  Omitted `size` → omit `imageConfig` entirely.
- Request via `mediaFetch(url, 'google', 'image', ...)` (bounds, proxyFetch,
  Retry-After relay, client-cancel folding all come free).
- Response: `boundedMediaJson` (32 MB cap, same as blaze), find first part with
  `inlineData.data`, b64-charset check, PNG/JPEG/WEBP magic check, `sharp`
  decode-validate under `cpuCanRunSharp()` guard (16 MP pixel limit) — copy the
  electronhub/blaze validation block nearly verbatim.
- Do NOT forward any `inlineData` URL fields (there are none — Gemini always
  inlines; nothing to download, no URL-guard concerns).

### 2. Tests — new `server/src/__tests__/services/google-images.test.ts`

Copy the `electronhub-images.test.ts` skeleton (in-memory DB, seeded
`media_models` row + encrypted `api_keys` row, `vi.spyOn(global, 'fetch')`):

- routes `gemini-2.5-flash-image` to the right URL with `x-goog-api-key`,
  correct generateContent body (`responseModalities: ["IMAGE"]`)
- extracts `inlineData.data` from a response that also contains a text part
- 400 on unallowlisted model id (fetch never called)
- 400 on `n=2`, 400 on unmapped `size`
- size mapping: 1024x1024→1:1, 1792x1024→16:9, 1024x1792→9:16, omitted→absent
- 502 on: no inlineData, bad b64, non-image bytes, substituted/empty candidates
- 429 upstream → MediaError 429 with `retryAfterMs` (Google sends Retry-After)
- no-key path → 401

### 3. Model discovery (`server/src/services/model-discovery.ts`)

The `KIND` regex table classifies model ids on `/v1/models` listing. `imagen`
is covered (`/^imagen\d*$/`) but `gemini-2.5-flash-image` matches nothing —
add `/-image$/` or `/flash-image/` to the image-kind rules so the model is
recognised as an image model when the key's model list is probed.

### 4. Docs

One line in `docs/OVERVIEW.md` media section if it lists image platforms.

## Deliberately out of scope (follow-up PRs)

- **img2img / `/v1/images/edits`** — needs: `ImageBody` accepts `image`
  (b64 or URL), `ImageParams.image`, parts builder that prepends the source
  image's `inlineData`, and a route decision (new `POST /images/edits` or an
  `image` field on `/images/generations`; OpenAI's edits endpoint is multipart,
  ours could stay JSON). Design question for the maintainer, not a blocker —
  the adapter case is written so a second call path slots in.
- n>1 via candidate looping.
- `imagen-4.0-generate-001` — different API (`:predict`), different pricing
  semantics; separate verification pass.
- Catalog rows — maintainer publishes after merge (premium → 30-day gate).

## Verification before PR

- `npm test -w server`, `tsc --noEmit`, `npm run lint`
- Live smoke against a real AI Studio key: txt2img returns a valid PNG through
  `/v1/images/generations` end-to-end, `X-Routed-Via: google`.
