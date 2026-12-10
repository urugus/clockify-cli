import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { type AppError, appError } from "../errors/app-error.js";
import type { ClockifyClient, SubmittedApprovalState } from "./client.js";
import type { ApprovalRequest } from "./schemas.js";

export type MonthlyApprovalInput = {
  readonly workspaceId: string;
  readonly userId: string;
  readonly month: string;
};

const approvalPageSize = 200;
const dayMs = 24 * 60 * 60 * 1000;
// A period starts at local midnight, which is at most 14 hours before UTC midnight.
const maxUtcOffsetMs = 14 * 60 * 60 * 1000;

export const monthOfPeriodStart = (start: string): string =>
  new Date(Date.parse(start) + maxUtcOffsetMs).toISOString().slice(0, 7);

const isMonthly = ({ dateRange }: ApprovalRequest): boolean =>
  Date.parse(dateRange.end) - Date.parse(dateRange.start) >= 27 * dayMs;

const searchState = (
  client: ClockifyClient,
  input: MonthlyApprovalInput,
  status: SubmittedApprovalState,
  page: number,
): ResultAsync<ApprovalRequest | undefined, AppError> =>
  client
    .listApprovalRequests({
      workspaceId: input.workspaceId,
      status,
      page,
      pageSize: approvalPageSize,
    })
    .andThen(({ items }) => {
      const found = items.find(
        (request) =>
          request.owner.userId === input.userId &&
          monthOfPeriodStart(request.dateRange.start) === input.month &&
          isMonthly(request),
      );
      // Results are newest first, so an older start means the month cannot appear later.
      const exhausted =
        items.length === 0 ||
        items.some((request) => monthOfPeriodStart(request.dateRange.start) < input.month);

      return found != null || exhausted
        ? okAsync(found)
        : searchState(client, input, status, page + 1);
    });

// Withdrawn and rejected requests can be submitted again, so they do not count.
// PENDING is searched first so that a request approved mid-search is still found.
export const findMonthlyApprovalRequest = (
  client: ClockifyClient,
  input: MonthlyApprovalInput,
): ResultAsync<ApprovalRequest | undefined, AppError> =>
  searchState(client, input, "PENDING", 1).andThen((pending) =>
    pending != null ? okAsync(pending) : searchState(client, input, "APPROVED", 1),
  );

export const submitMonthlyApprovalRequest = (
  client: ClockifyClient,
  input: MonthlyApprovalInput,
): ResultAsync<ApprovalRequest, AppError> =>
  findMonthlyApprovalRequest(client, input).andThen((existing) =>
    existing != null
      ? errAsync(
          appError(
            "validation_error",
            `${input.month} is already submitted (${existing.status.state}).`,
          ),
        )
      : client.submitApprovalRequest({
          workspaceId: input.workspaceId,
          periodStart: `${input.month}-01T00:00:00Z`,
        }),
  );
