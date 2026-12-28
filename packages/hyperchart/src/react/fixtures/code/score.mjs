import { readFile } from "node:fs/promises";

const PASSING_SCORE = 0.7;

function average(values) {
	return values.reduce((sum, value) => sum + value, 0) / Math.max(values.length, 1);
}

/** Scores a candidate by its ratings, and says whether it goes on. */
export async function scoreCandidate(_input, { env }) {
	const ratings = JSON.parse(await readFile(env.RATINGS, "utf8"));
	const score = average(ratings.map(({ value }) => value));
	return { type: score >= PASSING_SCORE ? "PASSED" : "REJECTED", score };
}
