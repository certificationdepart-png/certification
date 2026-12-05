import { createQueueLogRunId, recordQueueBatch } from "@/services/queue-system-log.service";
import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/api-auth";
import { handleRouteError } from "@/lib/api-response";
import { idParamSchema } from "@/lib/api-validation";
import { prisma } from "@/lib/db";
import { requestSyncJobs, MAX_SYNC_ENQUEUE_APPLICATIONS } from "@/services/sync-job-enqueue.service";
import { processOneSyncJobForSchool } from "@/services/google-sheets-sync.service";
import { processQueueBatch, MAX_QUEUE_JOBS, QUEUE_START_BUDGET_MS } from "@/services/sync-queue-runner.service";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  const startedAt = Date.now();
  try {
    await requireApiSession();
    const { id: schoolId } = idParamSchema.parse(await params);
    const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) return NextResponse.json({ error: "School not found" }, { status: 404 });

    const applications = await prisma.application.findMany({
      where: { schoolId }, orderBy: { id: "asc" }, take: MAX_SYNC_ENQUEUE_APPLICATIONS + 1, select: { id: true },
    });
    if (applications.length > MAX_SYNC_ENQUEUE_APPLICATIONS) {
      return NextResponse.json({ error: "School sync exceeds safe batch size", code: "SCHOOL_SYNC_BATCH_LIMIT", limit: MAX_SYNC_ENQUEUE_APPLICATIONS }, { status: 409 });
    }

    const { newJobs, alreadyActive } = await requestSyncJobs(schoolId, applications.map(a => a.id));
    const result = await processQueueBatch({ processOne: () => processOneSyncJobForSchool(schoolId), maxJobs: MAX_QUEUE_JOBS, deadlineAt: startedAt + QUEUE_START_BUDGET_MS });
    const details = {
      schoolId, requested: applications.length, newJobs, alreadyActive,
      // Legacy response field retained; it now includes processing jobs.
      alreadyPending: alreadyActive, ...result,
      durationMs: Date.now() - startedAt,
    };
    console.info("CERTIFICATION_MANUAL_SCHOOL_SYNC", JSON.stringify(details));
    await recordQueueBatch({ runId: createQueueLogRunId(), queue: "sync", schoolId, result, durationMs: details.durationMs });
    return NextResponse.json({ ok: true, enqueued: applications.length, newJobs, alreadyActive, alreadyPending: alreadyActive, ...result });
  } catch (error) {
    return handleRouteError(error);
  }
}
