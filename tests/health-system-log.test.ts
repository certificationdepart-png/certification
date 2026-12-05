import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ query: vi.fn(), inspect: vi.fn(), recover: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: m.query } }));
vi.mock("@/services/sync-health-diagnostics.service", () => ({ inspectSyncHealth: m.inspect }));
vi.mock("@/services/sync-job-recovery.service", () => ({ recoverStaleUnlockedSyncJobs: m.recover }));
vi.mock("@/services/system-log.service", () => ({ createSystemLogRunId: () => "test-run", tryWriteSystemLog: m.write }));
import { inspectNotificationHealth, logSystemHealth, recoverAndLogUnlockedJobs } from "@/services/health-system-log.service";
const runId = "12345678-1234-1234-1234-123456789abc";
const lock = { code: "LOCK_REVIEW_REQUIRED", schoolId: "school-1", count: 3, sampleJobIds: ["private-id"], severity: "critical", oldestAt: "2026-12-04T12:00:00Z" };
const notice = { code: "TELEGRAM_DELIVERY_REVIEW", schoolId: "school-2", count: 2 };
describe("Persistent health diagnostics", () => {
  beforeEach(() => { vi.resetAllMocks(); m.query.mockResolvedValue([]); m.inspect.mockResolvedValue([]); m.recover.mockResolvedValue([]); m.write.mockResolvedValue(true); });
  it("01 | reads counts only and does not touch pending or sent notifications", async () => {
    await expect(inspectNotificationHealth()).resolves.toEqual([]);
    const sql = m.query.mock.calls[0][0].join("?");
    expect(sql).toContain('FROM public."NotificationDelivery"');
    expect(sql).toContain('FROM public."OutboxEvent"');
    expect(sql).toContain("'application.rejection_notification', 'delayed_certificate_followup'");
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|FOR UPDATE)\b/i);
    expect(sql).not.toContain('payload'); expect(sql).not.toContain('claimToken');
    expect(m.query.mock.calls[0].slice(1)).toEqual([15]);
  });
  it("02 | reports review, stale sending and known failed independently", async () => {
    const rows = [notice, {...notice, code: "TELEGRAM_STALE_SENDING"}, {...notice, code: "TELEGRAM_DELIVERY_FAILED"}];
    m.query.mockResolvedValue(rows);
    expect(await inspectNotificationHealth()).toEqual(rows);
  });
  it("03 | strips extra sensitive fields from results", async () => {
    m.query.mockResolvedValue([{ ...notice, token: "secret", payload: "secret" }]);
    expect(await inspectNotificationHealth()).toEqual([notice]);
  });
  it("04 | rejects malformed or duplicate groups", async () => {
    for (const rows of [[{...notice, count: 0}], [{...notice, code: "unknown"}], [notice, notice]]) {
      m.query.mockResolvedValueOnce(rows);
      await expect(inspectNotificationHealth()).rejects.toThrow();
    }
  });
  it("05 | empty snapshot is not an error and performs no recovery", async () => {
    expect(await logSystemHealth(runId)).toEqual({runId, syncInspectionOk: true, notificationInspectionOk: true, syncIssueCount: 0, notificationIssueCount: 0, logged: 0, logFailures: 0});
    expect(m.write).not.toHaveBeenCalled(); expect(m.recover).not.toHaveBeenCalled();
  });
  it("06 | logs only aggregate fields with common run id", async () => {
    m.inspect.mockResolvedValue([lock]); m.query.mockResolvedValue([notice]);
    expect(await logSystemHealth(runId)).toMatchObject({syncIssueCount: 3, notificationIssueCount: 2, logged: 2});
    expect(m.write).toHaveBeenNthCalledWith(1, {runId, event: lock.code, schoolId: lock.schoolId, count: 3});
    expect(m.write).toHaveBeenNthCalledWith(2, {runId, event: notice.code, schoolId: notice.schoolId, count: 2});
  });
  it("07 | a failed sync inspection does not hide notification issues", async () => {
    m.inspect.mockRejectedValue(new Error("secret")); m.query.mockResolvedValue([notice]);
    expect(await logSystemHealth(runId)).toMatchObject({syncInspectionOk: false, notificationInspectionOk: true, notificationIssueCount: 2});
    expect(m.write).toHaveBeenCalledWith({runId, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR"});
    expect(JSON.stringify(m.write.mock.calls)).not.toContain("secret");
  });
  it("08 | a failed notification inspection is not reported as healthy", async () => {
    m.query.mockRejectedValue(new Error("secret")); m.inspect.mockResolvedValue([lock]);
    expect(await logSystemHealth(runId)).toMatchObject({syncInspectionOk: true, notificationInspectionOk: false, syncIssueCount: 3, logged: 2});
  });
  it("09 | a rejected log does not prevent subsequent logs", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      m.inspect.mockResolvedValue([lock]); m.query.mockResolvedValue([notice]); m.write.mockRejectedValueOnce(new Error("secret"));
      expect(await logSystemHealth(runId)).toMatchObject({logged: 1, logFailures: 1});
      expect(JSON.stringify(spy.mock.calls)).not.toContain("secret");
    } finally { spy.mockRestore(); }
  });
  it("10 | recovery is explicit and aggregates committed results per school", async () => {
    m.recover.mockResolvedValue([{ id: "a", schoolId: "one" }, { id: "b", schoolId: "one" }, { id: "c", schoolId: "two" }]);
    expect(await recoverAndLogUnlockedJobs(runId)).toEqual({runId, recovered: 3, logFailures: 0});
    expect(m.recover).toHaveBeenCalledTimes(1);
    expect(m.write).toHaveBeenNthCalledWith(1, {runId, event: "SYNC_JOB_RECOVERED", schoolId: "one", count: 2});
    expect(m.write).toHaveBeenNthCalledWith(2, {runId, event: "SYNC_JOB_RECOVERED", schoolId: "two", count: 1});
  });
  it("11 | never repeats recovery after logging fails", async () => {
    m.recover.mockResolvedValue([{ id: "a", schoolId: "one" }]); m.write.mockResolvedValue(false);
    expect(await recoverAndLogUnlockedJobs(runId)).toEqual({runId, recovered: 1, logFailures: 1});
    expect(m.recover).toHaveBeenCalledTimes(1);
  });
  it("12 | a failed recovery propagates without a false success log", async () => {
    m.recover.mockRejectedValue(new Error("recovery failed"));
    await expect(recoverAndLogUnlockedJobs(runId)).rejects.toThrow("recovery failed");
    expect(m.write).not.toHaveBeenCalled();
  });
});
