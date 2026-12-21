// Cron-only Worker (no public URL): pings the Render backend so it never goes to sleep. See wrangler.toml.
export default {
	async scheduled(controller, env) {
		const t0 = Date.now()
		let status = 0, note = ''
		try {
			const r = await fetch(env.TARGET, { headers: { 'user-agent': 'blr-radar-keepwarm/1 (+cloudflare cron)' }, signal: AbortSignal.timeout(90_000) })
			status = r.status
			// onrender.com sits behind a bot check: a challenge page means the ping never reached the app
			if (r.headers.get('cf-mitigated')) note = 'challenged'
			else if (r.ok) note = (await r.json().catch(() => ({}))).ok ? 'ok' : 'unexpected body'
			else note = 'http error'
		} catch (e) {
			note = String(e)
		}
		console.log(JSON.stringify({ status, note, ms: Date.now() - t0, cron: controller.cron }))
		if (note !== 'ok') throw new Error(`keep-warm ping failed: ${status} ${note}`)
	},
}
