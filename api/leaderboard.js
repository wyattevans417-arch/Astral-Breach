const SCORES = 'astral:leaderboard:scores';
const NAMES = 'astral:leaderboard:names';

function credentials() {
    return {
        url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN
    };
}

async function redis(command) {
    const { url, token } = credentials();
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(command),
        signal: AbortSignal.timeout(8000)
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error('Storage unavailable');
    return data.result;
}

module.exports = async function handler(req, res) {
    if (!['GET', 'POST'].includes(req.method)) {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }
    const { url, token } = credentials();
    if (!url || !token) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({ error: 'Leaderboard storage has not been connected' });
    }
    try {
        if (req.method === 'GET') {
            // Vercel can share this cached response across players.
            const scores = await redis(['ZREVRANGE', SCORES, 0, 49, 'WITHSCORES']);
            let rows = [];
            if (scores.length) {
                const ids = scores.filter((_, index) => index % 2 === 0);
                const names = await redis(['HMGET', NAMES, ...ids]);
                rows = ids.map((playerId, index) => ({
                    playerId, name: names[index] || 'PILOT', score: Number(scores[index * 2 + 1])
                }));
            }
            res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300');
            return res.status(200).json(rows);
        }
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { playerId, name, score, time, level, maxCombo } = body || {};
        if (
            typeof playerId !== 'string' || !/^[a-f0-9-]{36}$/i.test(playerId) ||
            typeof name !== 'string' || !/^[\w -]{2,12}$/.test(name) ||
            !Number.isSafeInteger(score) || score <= 0 ||
            !Number.isFinite(time) || time < 0 ||
            !Number.isInteger(level) || level < 1 || level > 100 ||
            !Number.isSafeInteger(maxCombo) || maxCombo < 1 ||
            score > 2000 + time * 1800 + 25 * maxCombo * (maxCombo + 3)
        ) {
            return res.status(400).json({ error: 'Invalid score' });
        }
        // Rate limit and personal-best update are atomic across concurrent instances.
        const result = await redis(['EVAL', `
            if redis.call('EXISTS', KEYS[3]) == 1 then return -1 end
            redis.call('SET', KEYS[3], '1', 'EX', 300)
            local previous = tonumber(redis.call('ZSCORE', KEYS[1], ARGV[1]) or '0')
            if tonumber(ARGV[2]) > previous then
                redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
                redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
            end
            return 1
        `, 3, SCORES, NAMES, 'astral:leaderboard:cooldown:' + playerId, playerId, score, name]);
        res.setHeader('Cache-Control', 'no-store');
        if (result === -1) {
            res.setHeader('Retry-After', '300');
            return res.status(429).json({ error: 'Please wait before submitting again' });
        }
        return res.status(200).json({ ok: true });
    } catch {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({ error: 'Leaderboard temporarily unavailable' });
    }
};
