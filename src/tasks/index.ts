import { createListingSearchSite } from "./listing-search.ts";
import { createExpenseReportSite } from "./expense-report.ts";
import { createAccountSettingsSite } from "./account-settings.ts";
import { createOrderReturnSite } from "./order-return.ts";
import { createTableReservationSite } from "./table-reservation.ts";
import { createInboxReplySite } from "./inbox-reply.ts";
import { createFlightBookingSite } from "./flight-booking.ts";
import { createLongFormSite } from "./long-form.ts";
import { createReportExportSite } from "./report-export.ts";
import { createResearchAnswerSite } from "./research-answer.ts";
import { createShopCheckoutSite } from "./shop-checkout.ts";
import { createSubscriptionCancelSite } from "./subscription-cancel.ts";
import type { TaskSite } from "./types.ts";

export const families: Record<string, () => TaskSite> = {
  "shop-checkout": createShopCheckoutSite,
  "long-form": createLongFormSite,
  "report-export": createReportExportSite,
  "subscription-cancel": createSubscriptionCancelSite,
  "research-answer": createResearchAnswerSite,
  "flight-booking": createFlightBookingSite,
  "inbox-reply": createInboxReplySite,
  "table-reservation": createTableReservationSite,
  "order-return": createOrderReturnSite,
  "account-settings": createAccountSettingsSite,
  "expense-report": createExpenseReportSite,
  "listing-search": createListingSearchSite,
};

export function createSite(family: string): TaskSite {
  if (!Object.hasOwn(families, family)) throw new Error("Unknown task family: " + family);
  return families[family]!();
}

/**
 * Raise this whenever a task family is added, removed or changed in a way that changes what
 * is measured. Validators discard stored standings and verdicts from another version.
 */
export const BENCHMARK_VERSION = 4;
