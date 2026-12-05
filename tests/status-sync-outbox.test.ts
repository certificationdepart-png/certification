import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmationDeliveryDeferredError, ConfirmationDeliveryReviewError } from "@/services/telegram/confirmation-delivery-errors";
// The partial module mock imports the real event builder. Its side-effect
// dependencies must remain isolated; this suite must never decrypt or send.
vi.mock("@/lib/crypto", () => ({
  decryptSecret: () => { throw new Error("Unexpected decryption in status/outbox test"); },
}));
vi.mock("@/services/telegram/telegram-confirmation-transport.service", () => ({
  sendTelegramConfirmationRequest: async () => { throw new Error("Unexpected Telegram request in status/outbox test"); },
}));
vi.mock("@/services/telegram/rejection-delivery.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telegram/rejection-delivery.service")>();
  return { ...actual, processRejectionNotificationById: mocks.reject, processClaimedRejectionNotification: mocks.processRejectionEvent };
});

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(),
  processJob: vi.fn(),
  confirm: vi.fn(),
  reject: vi.fn(),
  processRejectionEvent: vi.fn(),
  appFind: vi.fn(),
  appUpdate: vi.fn(),
  historyCreate: vi.fn(),
  reasonFind: vi.fn(),
  transaction: vi.fn(),
  eventCreate: vi.fn(),
  eventFind: vi.fn(),
  eventClaim: vi.fn(),
  eventFindUnique: vi.fn(),
  eventUpdate: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    application: {
      findFirst: mocks.appFind,
      update: mocks.appUpdate,
    },
    applicationStatusHistory: {
      create: mocks.historyCreate,
    },
    rejectionReason: {
      findFirst: mocks.reasonFind,
    },
    $transaction: mocks.transaction,
    outboxEvent: {
      create: mocks.eventCreate,
      findFirst: mocks.eventFind,
      updateMany: mocks.eventClaim,
      findUnique: mocks.eventFindUnique,
      update: mocks.eventUpdate,
    },
  },
}));

vi.mock("@/services/google-sheets-sync.service", () => ({
  enqueueSyncJob: mocks.enqueue,
  processSyncJobById: mocks.processJob,
}));

vi.mock(
  "@/services/telegram/telegram-notification.service",
  () => ({
    sendConfirmationNotifications: mocks.confirm,

  }),
);

vi.mock("@/lib/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/observability", () => ({
  observability: {
    increment: vi.fn(),
  },
}));

import {
  updateApplicationStatus,
  rejectApplication,
} from "@/services/applications.service";

import {
  processOneOutboxEvent,
} from "@/services/outbox.service";

const APP = "app-1";
const SCHOOL = "school-1";

function prepareEvent(
  payload: Record<string, unknown>,
) {
  mocks.eventFind.mockResolvedValue({
    id: "event-1",
  });

  mocks.eventClaim.mockResolvedValue({
    count: 1,
  });

  mocks.eventFindUnique.mockResolvedValue({
    id: "event-1",
    eventType: "application.status_changed",
    attemptCount: 0,
    payload,
  });
}

function createdEventPayload() {
  return mocks.eventCreate.mock.calls.find(([args]) => args.data.eventType === "application.status_changed")![0].data.payload;
}

describe("Status sync and Outbox lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();

    mocks.enqueue.mockResolvedValue("job-1");
    mocks.processJob.mockResolvedValue(true);

    mocks.appFind.mockResolvedValue({
      id: APP,
      schoolId: SCHOOL,
      status: "submitted",
    });

    mocks.appUpdate.mockResolvedValue({});
    mocks.historyCreate.mockResolvedValue({});

    mocks.transaction.mockResolvedValue([
      {
        id: APP,
        chatId: "mock-chat",
        courses: [],
      },
    ]);

    mocks.reasonFind.mockResolvedValue({
      id: "reason-1",
      messageText: "Mock rejection reason",
    });

    mocks.eventCreate.mockResolvedValue({
      id: "event-1",
    });

    mocks.eventUpdate.mockResolvedValue({});
    mocks.confirm.mockResolvedValue(undefined);
    mocks.reject.mockResolvedValue(undefined);
  });

  it("01 | tracks approved status sync without duplicate enqueue", async () => {
    await updateApplicationStatus(
      APP, SCHOOL, "approved",
    );

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(1);

    expect(mocks.processJob)
      .toHaveBeenCalledWith("job-1");

    expect(createdEventPayload()).toEqual({
      applicationId: APP,
      schoolId: SCHOOL,
      newStatus: "approved",
      syncJobId: "job-1",
    });

    expect(mocks.confirm)
      .toHaveBeenCalledWith(APP);

    expect(
      mocks.eventCreate.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      mocks.enqueue.mock.invocationCallOrder[0],
    );

    expect(
      mocks.processJob.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      mocks.eventCreate.mock.invocationCallOrder[0],
    );

    prepareEvent(createdEventPayload());

    expect(await processOneOutboxEvent()).toBe(true);

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(1);

    expect(mocks.eventUpdate).toHaveBeenCalledWith({
      where: { id: "event-1" },
      data: expect.objectContaining({
        status: "completed",
      }),
    });
  });

  it("02 | preserves rejection notifications", async () => {
    await rejectApplication(
      APP, SCHOOL, "reason-1",
    );

    expect(mocks.processJob)
      .toHaveBeenCalledWith("job-1");

    const rejection = mocks.eventCreate.mock.calls.find(([args]) => args.data.eventType === "application.rejection_notification")![0].data;
    expect(rejection).toMatchObject({ applicationId: APP, schoolId: SCHOOL, status: "pending", payload: { applicationId: APP, schoolId: SCHOOL, rejectionReasonId: "reason-1", messageText: "Mock rejection reason" } });
    expect(rejection.id).toBe(`rejection:${rejection.payload.historyId}`);
    expect(mocks.historyCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ id: rejection.payload.historyId, applicationId: APP, toStatus: "rejected" }) });
    expect(mocks.transaction.mock.calls[0][0]).toHaveLength(3);
    expect(mocks.reject).toHaveBeenCalledWith(rejection.id);

    expect(createdEventPayload()).toEqual({
      applicationId: APP,
      schoolId: SCHOOL,
      newStatus: "rejected",
      syncJobId: "job-1",
    });

    prepareEvent(createdEventPayload());

    expect(await processOneOutboxEvent()).toBe(true);

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(1);

    expect(mocks.confirm)
      .not.toHaveBeenCalled();
  });

  it("03 | keeps notification flow when Sheets processing fails", async () => {
    mocks.processJob.mockRejectedValueOnce(
      new Error("Mock Google API failure"),
    );

    await updateApplicationStatus(
      APP, SCHOOL, "approved",
    );

    expect(createdEventPayload().syncJobId)
      .toBe("job-1");

    expect(mocks.confirm)
      .toHaveBeenCalledWith(APP);

    prepareEvent(createdEventPayload());

    expect(await processOneOutboxEvent()).toBe(true);

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(1);
  });

  it("04 | retains Outbox fallback if job creation fails", async () => {
    mocks.enqueue.mockRejectedValueOnce(
      new Error("Mock queue creation failure"),
    );

    await updateApplicationStatus(
      APP, SCHOOL, "approved",
    );

    expect(createdEventPayload())
      .not.toHaveProperty("syncJobId");

    expect(mocks.processJob)
      .not.toHaveBeenCalled();

    expect(mocks.confirm)
      .toHaveBeenCalledWith(APP);

    prepareEvent(createdEventPayload());

    expect(await processOneOutboxEvent()).toBe(true);

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(2);
  });

  it("05 | preserves processing of legacy status events", async () => {
    prepareEvent({
      applicationId: APP,
      schoolId: SCHOOL,
      newStatus: "approved",
    });

    expect(await processOneOutboxEvent()).toBe(true);

    expect(mocks.enqueue)
      .toHaveBeenCalledWith(SCHOOL, APP);

    expect(mocks.confirm)
      .toHaveBeenCalledWith(APP);
  });

  it("06 | avoids duplicate job in missing Outbox table fallback", async () => {
    mocks.eventCreate.mockRejectedValueOnce(
      new Error("TableDoesNotExist: OutboxEvent"),
    );

    await updateApplicationStatus(
      APP, SCHOOL, "approved",
    );

    expect(mocks.enqueue)
      .toHaveBeenCalledTimes(1);

    expect(mocks.processJob)
      .toHaveBeenCalledWith("job-1");

    expect(mocks.confirm)
      .toHaveBeenCalledWith(APP);
  });


  it("07 | preserves exact Telegram retry time without consuming an Outbox attempt", async () => {
    const retryAt = new Date(Date.now() + 600_000);
    prepareEvent({ applicationId: APP, schoolId: SCHOOL, newStatus: "approved", syncJobId: "job-1" });
    mocks.confirm.mockRejectedValueOnce(new ConfirmationDeliveryDeferredError(retryAt));
    await expect(processOneOutboxEvent()).rejects.toMatchObject({ message: "CONFIRMATION_DELIVERY_DEFERRED" });
    expect(mocks.eventUpdate).toHaveBeenCalledWith({ where: { id: "event-1" }, data: { status: "pending", nextAttemptAt: retryAt, lastError: "CONFIRMATION_DELIVERY_DEFERRED" } });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("08 | preserves the legacy event sync reference before a notification retry", async () => {
    prepareEvent({ applicationId: APP, schoolId: SCHOOL, newStatus: "approved" });
    mocks.confirm.mockRejectedValueOnce(new ConfirmationDeliveryDeferredError(new Date(Date.now() + 60_000)));
    await expect(processOneOutboxEvent()).rejects.toThrow("CONFIRMATION_DELIVERY_DEFERRED");
    expect(mocks.eventUpdate).toHaveBeenCalledWith({ where: { id: "event-1" }, data: { payload: { applicationId: APP, schoolId: SCHOOL, newStatus: "approved", syncJobId: "job-1" } } });
    expect(mocks.eventUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.confirm.mock.invocationCallOrder[0]);
  });

  it("09 | stops automatic Outbox retries for a review-required delivery", async () => {
    prepareEvent({ applicationId: APP, schoolId: SCHOOL, newStatus: "approved", syncJobId: "job-1" });
    mocks.confirm.mockRejectedValueOnce(new ConfirmationDeliveryReviewError());
    await expect(processOneOutboxEvent()).rejects.toThrow("CONFIRMATION_DELIVERY_REVIEW_REQUIRED");
    expect(mocks.eventUpdate).toHaveBeenCalledWith({ where: { id: "event-1" }, data: { status: "failed", nextAttemptAt: null, lastError: "CONFIRMATION_DELIVERY_REVIEW_REQUIRED" } });
  });

  it("10 | preserves approval and schedules follow-up when immediate notification is deferred", async () => {
    vi.stubEnv("DELAYED_FOLLOWUPS_ENABLED", "true");
    vi.stubEnv("DELAYED_FOLLOWUPS_START_AT", "2020-01-01T00:00:00Z");
    try {
      mocks.transaction.mockResolvedValue([{ id: APP, chatId: "mock-chat", courses: [{ courseId: "course-1", course: { delayedMessageEnabled: true, delayedMessageText: "Mock follow-up", delayedMessageDays: 2 } }] }]);
      mocks.confirm.mockRejectedValueOnce(new ConfirmationDeliveryDeferredError(new Date(Date.now() + 60_000)));
      await expect(updateApplicationStatus(APP, SCHOOL, "approved")).resolves.toMatchObject({ id: APP });
      expect(mocks.eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ id: `followup:${APP}:course-1`, eventType: "delayed_certificate_followup" }) });
    } finally { vi.unstubAllEnvs(); }
  });

  it("11 | dispatches claimed rejection outside generic status retry", async () => {
    const event = { id: "rejection:history-1", eventType: "application.rejection_notification", status: "processing", applicationId: APP, schoolId: SCHOOL, payload: {}, attemptCount: 0 };
    mocks.eventFind.mockResolvedValue({ id: event.id });
    mocks.eventClaim.mockResolvedValue({ count: 1 });
    mocks.eventFindUnique.mockResolvedValue(event);
    mocks.processRejectionEvent.mockRejectedValue(new Error("mock finalization failure"));
    await expect(processOneOutboxEvent()).rejects.toThrow("mock finalization failure");
    expect(mocks.processRejectionEvent).toHaveBeenCalledWith(event);
    expect(mocks.eventUpdate).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
