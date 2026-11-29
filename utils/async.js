// ================================================================
// ASYNC UTILITIES
// ================================================================

export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Run an async mapper over items with a concurrency limit.
 * Results keep the input order.
 */
export async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    async function worker() {
        while (true) {
            const i = next++;
            if (i >= items.length) return;
            results[i] = await fn(items[i], i);
        }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
    return results;
}

/** Split an array into chunks of `size`. */
export function chunk(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}
