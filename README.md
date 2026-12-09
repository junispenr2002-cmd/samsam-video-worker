# SamSam render worker

Turns the HTML you paste in the SamSam LinkedIn Post plugin into an MP4 on a server (Node + Chromium + ffmpeg).

## Put it on Render.com
1. Put this folder in a GitHub repository (the folder's files at the top level: `Dockerfile`, `server.js`, `package.json`, `render.yaml`).
2. Render dashboard > **New > Blueprint** > pick the repository. It reads `render.yaml`, builds the Docker image and creates the service with a generated `WORKER_KEY`.
   (Or **New > Web Service**, runtime **Docker**, and add the environment variable `WORKER_KEY` yourself: any long random string.)
3. Use the **Starter** plan or bigger. Chromium at 1080 x 1920 does not fit in the 512 MB of the free plan, and a free service also sleeps after 15 minutes (the first request then takes about a minute).
4. When it is live, copy:
   - the service address, e.g. `https://samsam-video-worker.onrender.com`
   - the key: service > **Environment** > `WORKER_KEY` (reveal it)
5. WordPress admin > **LinkedIn Post > Render worker**: paste both, **Save**, **Test connection**.

## Notes
- One video at a time; up to 5 wait in the queue. Finished videos are kept 30 minutes, then deleted. Jobs live in memory: if the service restarts, a running job is lost.
- The page is played on a virtual clock (timers, requestAnimationFrame, Date, CSS animations and transitions), screenshotted at 30 fps and encoded with ffmpeg to H.264. Not reproduced: canvas drawing, video, audio, WebGL, Math.random().
- Pages can use external fonts, stylesheets and images (the worker has internet access).

## API (all except /health need `Authorization: Bearer <WORKER_KEY>`)
- `GET /health`
- `GET /ping` -> `{ok, version}`
- `POST /render` `{html, width, height, outW, outH, seconds}` -> `202 {id}`
- `GET /jobs/:id` -> `{state: queued|running|done|failed|cancelled, done, total, error}`
- `GET /jobs/:id/video` -> the MP4
- `DELETE /jobs/:id` -> cancel

## Many workers (plugin 1.4.0 and newer)
`render.yaml` now describes 20 services from this one repo (`samsam-video-worker`, `samsam-video-worker-02` ... `-20`), each with its own `WORKER_KEY`. In the plugin the video is cut into 1-second pieces and handed to the workers in list order, one piece at a time per worker; the first healthy worker joins them.
- Render dashboard > Blueprints > your blueprint > **Sync** (or create the Blueprint) after pushing the new `render.yaml`. Check the **plan** of each service in the file first: `free` here; if your first service is on Starter, Sync would change it.
- For every service, copy its address and its `WORKER_KEY`, and paste lines like `https://samsam-video-worker-02.onrender.com | KEY` into the plugin's list. Order matters: it is the order pieces are handed out.
- New endpoints in 1.1.0: `POST /pages` (upload the page once), `POST /render` with `pageId`, `startFrame`, `frames`, and `POST /assemble` `{parts:[{url,key,id}]}` (joins the pieces; it only fetches `https` addresses with no path).
