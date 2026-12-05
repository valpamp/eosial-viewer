/* Raster tile renderer shared by the browser worker and its single-threaded fallback. */
(function (scope) {
    'use strict';

    function renderer(GeoTIFF, palettes) {
        const datasets = new Map();
        const lookup = Object.fromEntries(Object.entries(palettes).map(([name, palette]) =>
            [name, new Uint32Array(new Uint8Array(palette.flatMap(rgb => [...rgb, 255])).buffer)]));
        function dataset(url, retry) {
            const key = retry ? `retry:${url}` : url;
            if (datasets.has(key)) {
                const entry = datasets.get(key);
                datasets.delete(key);
                datasets.set(key, entry);
                return entry;
            }
            const tiff = GeoTIFF.fromCustomClient(new BoundedClient(url), {
                allowFullFile: false,
                blockSize: retry ? 32768 : 16384,
                cacheSize: retry ? 128 : 64
            });
            const images = new Map();
            const entry = {
                image(index) {
                    if (!images.has(index)) images.set(index, tiff.then(file => file.getImage(index)));
                    return images.get(index);
                },
                count: () => tiff.then(file => file.getImageCount())
            };
            entry.forget = () => { if (datasets.get(key) === entry) datasets.delete(key); };
            tiff.catch(entry.forget);
            datasets.set(key, entry);
            if (datasets.size > 2) datasets.delete(datasets.keys().next().value);
            return entry;
        }

        // geotiff.js shares each in-flight block request between all reads of a source, and
        // issues its header, IFD and internal retry reads without a signal. One response that
        // never arrives would then block every later read of those bytes, so every request
        // has its own time limit, each tile has an overall one, and a source that failed or
        // timed out is dropped and rebuilt.
        const REQUEST_TIMEOUT = 15000;
        const TILE_TIMEOUT = 30000;
        class BoundedClient {
            constructor(url) {
                this.url = url;
            }
            async request({ headers, signal } = {}) {
                // The signal also bounds reading the body. A timeout is reported as an
                // AbortError, the only failure geotiff.js retries instead of rethrowing.
                const limit = AbortSignal.timeout(REQUEST_TIMEOUT);
                const bounded = promise => promise.catch(error => {
                    throw limit.aborted ? new DOMException('Range request timed out', 'AbortError') : error;
                });
                const response = await bounded(fetch(this.url, { headers, signal: either(signal, limit) }));
                return {
                    ok: response.ok,
                    status: response.status,
                    getHeader: name => response.headers.get(name),
                    getData: () => bounded(response.arrayBuffer())
                };
            }
        }
        function within(promise, signal) {
            if (signal.aborted) return Promise.reject(signal.reason);
            return new Promise((resolve, reject) => {
                const stop = () => reject(signal.reason);
                signal.addEventListener('abort', stop, { once: true });
                promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
            });
        }
        function either(first, second) {
            if (!first) return second;
            const both = new AbortController();
            for (const signal of [first, second]) {
                if (signal.aborted) both.abort(signal.reason);
                else signal.addEventListener('abort', () => both.abort(signal.reason), { once: true });
            }
            return both.signal;
        }

        function latitude(tileY, zoom) {
            const radians = Math.PI * (1 - 2 * tileY / (2 ** zoom));
            return Math.atan(Math.sinh(radians)) * 180 / Math.PI;
        }

        async function render({ bounds, x, y, z, size, minimum, scheme }, raster, isCurrent, signal) {
            const colors = lookup[scheme];
            const [west, south, east, north] = bounds;
            const stepX = 360 / (2 ** z);
            const westTile = x * stepX - 180;
            const northTile = latitude(y, z);
            const southTile = latitude(y + 1, z);
            const left = Math.max(west, westTile);
            const right = Math.min(east, westTile + stepX);
            const bottom = Math.max(south, southTile);
            const top = Math.min(north, northTile);
            if (left >= right || bottom >= top) return null;

            const image = await within(raster.image(0), signal);
            if (!isCurrent()) return null;
            const [dx, dySigned] = image.getResolution();
            const dy = Math.abs(dySigned);
            const pixelX = stepX / size;
            const pixelY = (northTile - southTile) / size;
            const imageCount = await within(raster.count(), signal);
            let index = 0;
            while (index + 1 < imageCount && dx * 2 ** (index + 1) <= pixelX
                   && dy * 2 ** (index + 1) <= pixelY) index++;
            const overview = index ? await within(raster.image(index), signal) : image;
            if (!isCurrent()) return null;
            const resX = dx * 2 ** index;
            const resY = dy * 2 ** index;
            const firstCol = Math.max(0, Math.floor((left - west) / resX));
            const lastCol = Math.min(overview.getWidth(), Math.ceil((right - west) / resX));
            const firstRow = Math.max(0, Math.floor((north - top) / resY));
            const lastRow = Math.min(overview.getHeight(), Math.ceil((north - bottom) / resY));
            if (lastCol <= firstCol || lastRow <= firstRow) return null;
            const values = await within(overview.readRasters({
                window: [firstCol, firstRow, lastCol, lastRow], samples: [0], interleave: true, signal
            }), signal);
            if (!isCurrent()) return null;

            const buffer = new Uint32Array(size * size);
            const columns = new Int32Array(size);
            for (let col = 0; col < size; col++) {
                const lon = westTile + (col + 0.5) * pixelX;
                const source = Math.floor((lon - west) / resX) - firstCol;
                columns[col] = lon >= west && lon < east && source >= 0 && source < lastCol - firstCol ? source : -1;
            }
            for (let row = 0; row < size; row++) {
                const lat = latitude(y + (row + 0.5) / size, z);
                const sourceRow = Math.floor((north - lat) / resY);
                if (lat > north || lat < south || sourceRow < firstRow || sourceRow >= lastRow) continue;
                const sourceOffset = (sourceRow - firstRow) * (lastCol - firstCol);
                const targetOffset = row * size;
                for (let col = 0; col < size; col++) {
                    const source = columns[col];
                    if (source === -1) continue;
                    const value = values[sourceOffset + source];
                    if (value !== 65535) {
                        buffer[targetOffset + col] = colors[Math.max(0, Math.min(colors.length - 1, value - minimum))];
                    }
                }
            }
            return buffer.buffer;
        }

        // `cancelled` aborts the tile's reads when Leaflet unloads it (new date, palette or view).
        return async (tile, isCurrent, cancelled) => {
            for (let attempt = 0; ; attempt++) {
                // The retry uses a separate range cache so failed data reads are not reused.
                const raster = dataset(tile.url, attempt > 0);
                try {
                    return await render(tile, raster, isCurrent, either(cancelled, AbortSignal.timeout(TILE_TIMEOUT)));
                } catch (error) {
                    if (!isCurrent()) return null;
                    raster.forget();
                    if (attempt === 1) throw error;
                }
            }
        };
    }

    if (typeof document !== 'undefined') {
        scope.EV.createLfmcRenderer = renderer;
        return;
    }

    let render;
    const current = new Map();
    scope.onmessage = async ({ data }) => {
        if (data.init) {
            importScripts(data.init);
            render = renderer(scope.GeoTIFF, data.palettes);
            return;
        }
        if (data.cancel) {
            current.get(data.id)?.abort();
            current.delete(data.id);
            return;
        }
        const job = new AbortController();
        current.set(data.id, job);
        try {
            const buffer = await render(data.tile, () => !job.signal.aborted, job.signal);
            scope.postMessage({ id: data.id, buffer }, buffer ? [buffer] : []);
        } catch (error) {
            scope.postMessage({ id: data.id, error: String(error?.message || error) });
        } finally {
            current.delete(data.id);
        }
    };
})(self);
