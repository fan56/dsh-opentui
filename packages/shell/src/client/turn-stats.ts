/** Compute tokens per second from token count and elapsed milliseconds. */
export function tokensPerSecond(tokens: number, ms: number): number | null {
	if (ms <= 0 || tokens <= 0) return null
	return (tokens * 1000) / ms
}
