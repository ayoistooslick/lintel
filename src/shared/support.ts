/**
 * The public support details.
 *
 * These are intentionally public: they are the account a well-wisher sends a
 * voluntary contribution to, shown on a page anyone can open. They are kept in
 * one place so the page cannot drift from what is printed, and they are not
 * environment configuration — changing them is a code change, reviewed like
 * any other.
 */
export const SUPPORT_PAYMENT = {
  provider: "OPay",
  accountName: "David",
  accountNumber: "9012834275",
} as const;

/** The details exactly as a person would type them into their bank app. */
export const SUPPORT_DETAILS_TEXT = `${SUPPORT_PAYMENT.provider}\n${SUPPORT_PAYMENT.accountName}\n${SUPPORT_PAYMENT.accountNumber}`;
