export const TRACE_LIMITS = {
	maxDiskBytes: 8 * 1024 * 1024 * 1024,
	maxBufferBytes: 8 * 1024 * 1024,
	maxEventBytes: 512 * 1024,
	batchBytes: 1024 * 1024,
	segmentBytes: 20 * 1024 * 1024,
	segmentDurationMs: 24 * 60 * 60 * 1000,
	retentionMs: 30 * 24 * 60 * 60 * 1000,
	flushIntervalMs: 500,
	maintenanceIntervalMs: 10 * 60 * 1000,
	closeTimeoutMs: 2000,
};

export type TraceLimits = typeof TRACE_LIMITS;
