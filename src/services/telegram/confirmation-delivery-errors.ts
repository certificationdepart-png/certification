/** Retry scheduling is separate from Telegram delivery attempt counting. */
export class ConfirmationDeliveryDeferredError extends Error {
  constructor(public readonly retryAt: Date) {
    super("CONFIRMATION_DELIVERY_DEFERRED");
    this.name = "ConfirmationDeliveryDeferredError";
  }
}

export class ConfirmationDeliveryReviewError extends Error {
  constructor() {
    super("CONFIRMATION_DELIVERY_REVIEW_REQUIRED");
    this.name = "ConfirmationDeliveryReviewError";
  }
}
