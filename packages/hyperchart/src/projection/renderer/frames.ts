/** Runs `callback` after `count` animation frames; the result cancels it. */
export function afterFrames(count: number, callback: () => void): () => void {
	let frame = requestAnimationFrame(function step() {
		count -= 1;
		if (count <= 0) {
			callback();
			return;
		}
		frame = requestAnimationFrame(step);
	});
	return () => cancelAnimationFrame(frame);
}
