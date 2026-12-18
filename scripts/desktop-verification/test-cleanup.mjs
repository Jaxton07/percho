export async function finishCleanup(actions) {
	const results = await Promise.allSettled(actions.map((action) => Promise.resolve().then(action)));
	const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
	if (failures.length) throw new AggregateError(failures, "Private verification test cleanup failed");
}
