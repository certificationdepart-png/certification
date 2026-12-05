import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/api-auth";
import { handleRouteError } from "@/lib/api-response";
import { prisma } from "@/lib/db";
import { enqueueSyncJob, processSyncJobById } from "@/services/google-sheets-sync.service";

type Params = { params: Promise<{ id: string }> };

export async function POST(_request: Request, { params }: Params) {
  try {
    await requireApiSession();
    const { id } = await params;
    const job = await prisma.syncJob.findUnique({ where: { id }, include: { application: { select: { schoolId: true } } } });
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
    if (!job.application || job.application.schoolId !== job.schoolId) {
      return NextResponse.json({ error: "Invalid job school reference" }, { status: 409 });
    }
    let jobId = job.id;
    if (job.status === "failed" || job.status === "completed") {
      jobId = await enqueueSyncJob(job.schoolId, job.applicationId);
    } else if (job.status !== "pending" && job.status !== "processing") {
      return NextResponse.json({ error: "Unsupported job status" }, { status: 409 });
    }
    let processed = false;
    try {
      processed = await processSyncJobById(jobId);
    } catch {
      // Keep the existing response contract. The lifecycle service owns state.
    }
    return NextResponse.json({ ok: true, processed, jobId });
  } catch (error) {
    return handleRouteError(error);
  }
}
