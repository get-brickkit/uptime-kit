-- Before 0.1.2, two overlapping checks could open two incidents for one outage, and only one of them closed.
-- An open incident is real only when its monitor is down and has failed since the incident began. Any other ends
-- at the monitor's first recovery after it, or, when no recovery is recorded, at its own start.
UPDATE "incidents" AS i
SET "resolved_at" = e."at", "duration_ms" = e."at" - i."started_at"
FROM (
	SELECT o."id", coalesce(least(
		(SELECT min(r."resolved_at") FROM "incidents" r WHERE r."monitor_id" = o."monitor_id" AND r."resolved_at" >= o."started_at"),
		(SELECT min(c."checked_at") FROM "checks" c WHERE c."monitor_id" = o."monitor_id" AND c."ok" AND c."checked_at" >= o."started_at")
	), o."started_at") AS "at"
	FROM "incidents" o
	LEFT JOIN "monitors" m ON m."id" = o."monitor_id"
	WHERE o."resolved_at" IS NULL
		AND NOT coalesce(m."state" = 'down' AND m."failing_since" = o."started_at", false)
) AS e
WHERE i."id" = e."id";
