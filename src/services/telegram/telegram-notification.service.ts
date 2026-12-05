import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { readConfirmationDelivery, type ConfirmationKind } from "@/services/notification-delivery.service";
import { deliverConfirmationOnce } from "@/services/telegram/telegram-confirmation-transport.service";
import { ConfirmationDeliveryDeferredError, ConfirmationDeliveryReviewError } from "@/services/telegram/confirmation-delivery-errors";
import { decryptSecret } from "@/lib/crypto";


const AFTER_CONFIRMATION_FALLBACK =
  "Доброго дня, {{name}} 🫶\n\nДані для отримання сертифіката перевірено та прийнято ✅\nОчікуйте оформлення та відправку Ваших документів протягом {{days}} днів ✉️";
const NOVA_POSHTA_WARNING_FALLBACK =
  "☝️ Відповідальність за стан документів під час доставки несе Нова пошта.\n\nУ разі пошкодження, будь ласка, оформіть акт у відділенні та надішліть нам його фото — ми здійснимо повторне відправлення 💌\n\nПовторне відправлення можливе й без акту, однак акт необхідний для компенсації за очікування та незручності 📦";

async function getTemplateText(schoolId: string, code: string, fallback: string): Promise<string> {
  const template = await prisma.messageTemplate.findUnique({
    where: { schoolId_code: { schoolId, code } },
    select: { text: true },
  });
  return template?.text ?? fallback;
}

function substituteVariables(text: string, variables: Record<string, string>): string {
  return Object.entries(variables).reduce((acc, [key, value]) => {
    return acc.replaceAll(`{{${key}}}`, String(value));
  }, text);
}

type ConfirmationSnapshot = {
  id: string;
  schoolId: string;
  chatId: string;
  deliveryMode: string;
};

function deferConfirmation(): ConfirmationDeliveryDeferredError {
  return new ConfirmationDeliveryDeferredError(new Date(Date.now() + 30_000));
}

async function stillRequiresConfirmation(application: ConfirmationSnapshot): Promise<boolean> {
  const current = await prisma.application.findUnique({
    where: { id: application.id },
    select: { status: true, confirmationNotifiedAt: true, schoolId: true, chatId: true, deliveryMode: true },
  });
  if (!current || current.status !== "approved" || current.confirmationNotifiedAt) return false;
  if (current.schoolId !== application.schoolId || current.chatId !== application.chatId || current.deliveryMode !== application.deliveryMode) {
    throw deferConfirmation();
  }
  return true;
}

async function sendRegisteredConfirmation(
  application: ConfirmationSnapshot,
  kind: ConfirmationKind,
  botToken: string,
  text: string,
): Promise<boolean> {
  const key = { applicationId: application.id, schoolId: application.schoolId, kind };
  const result = await deliverConfirmationOnce(key, botToken, { chat_id: application.chatId, text });

  if (result === "sent") {
    // The transport persisted sent before we reached this optional history write.
    try {
      await prisma.outgoingMessageLog.create({ data: { schoolId: application.schoolId, chatId: application.chatId, text } });
    } catch {
      logger.warn("Confirmation sent but outgoing-message log failed", { applicationId: application.id, schoolId: application.schoolId, kind });
    }
    return true;
  }
  if (result === "already_sent") return true;
  if (result === "sending") throw deferConfirmation();
  if (result === "retryable") {
    // Read the persisted schedule, not an independently calculated backoff.
    const state = await readConfirmationDelivery(key);
    if (state?.status === "sent") return true;
    if (state?.status === "sending") throw deferConfirmation();
    if (state?.status === "retryable" && state.nextAttemptAt) {
      throw new ConfirmationDeliveryDeferredError(new Date(Math.max(Date.now() + 1_000, state.nextAttemptAt.getTime())));
    }
    throw new ConfirmationDeliveryReviewError();
  }
  if (result === "not_eligible_or_missing" && !(await stillRequiresConfirmation(application))) return false;
  throw new ConfirmationDeliveryReviewError();
}

export async function sendConfirmationNotifications(
  applicationId: string,
): Promise<void> {
  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    include: {
      school: { select: { id: true, telegramBotTokenEnc: true } },
      courses: { include: { course: { select: { daysToSend: true } } } },
    },
  });

  if (!application || application.status !== "approved") return;
  if (application.confirmationNotifiedAt) return;

  const botToken = decryptSecret(application.school.telegramBotTokenEnc);
  const maxDays =
    application.courses.length > 0
      ? Math.max(...application.courses.map((ac) => ac.course.daysToSend))
      : 7;

  const afterConfirmationText = await getTemplateText(
    application.schoolId,
    "after_confirmation",
    AFTER_CONFIRMATION_FALLBACK,
  );
  const message1 = substituteVariables(afterConfirmationText, {
    name: application.studentNameUa,
    days: String(maxDays),
  });

  if (!(await sendRegisteredConfirmation(application, "after_confirmation", botToken, message1))) return;

  if (application.deliveryMode === "ua") {
    const novaPoshtaText = await getTemplateText(
      application.schoolId,
      "nova_poshta_warning",
      NOVA_POSHTA_WARNING_FALLBACK,
    );
    if (!(await sendRegisteredConfirmation(application, "nova_poshta_warning", botToken, novaPoshtaText))) return;
  }

  const marked = await prisma.application.updateMany({
    where: {
      id: applicationId,
      schoolId: application.schoolId,
      status: "approved",
      chatId: application.chatId,
      deliveryMode: application.deliveryMode,
      confirmationNotifiedAt: null,
    },
    data: { confirmationNotifiedAt: new Date() },
  });
  if (marked.count === 0 && await stillRequiresConfirmation(application)) throw deferConfirmation();
}
