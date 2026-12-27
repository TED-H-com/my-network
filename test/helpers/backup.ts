export const inspection = {
	manifest: {
		format: "my-network-backup" as const,
		version: 1 as const,
		createdAt: "2026-01-01T00:00:00Z",
		appVersion: "1",
		schemaVersion: "1",
		tables: [],
		blobs: { count: 0, bytes: 0 },
		missingBlobs: [],
		picturesIncluded: false,
	},
	uploadId: "a".repeat(22),
	expiresAt: "2026-01-01T01:00:00Z",
};
