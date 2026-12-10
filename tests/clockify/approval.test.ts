import { describe, expect, it, vi } from "vitest";
import {
  findMonthlyApprovalRequest,
  monthOfPeriodStart,
  submitMonthlyApprovalRequest,
} from "../../src/clockify/approval.js";
import { createClockifyClient, type FetchLike } from "../../src/clockify/client.js";

const jsonResponse = (json: unknown, status = 200): Response =>
  new Response(JSON.stringify(json), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const clientWithFetch = (fetchImpl: FetchLike) =>
  createClockifyClient({
    apiBaseUrl: "https://api.clockify.me/api/v1",
    reportsBaseUrl: "https://reports.api.clockify.me/v1",
    apiKey: "key",
    fetchImpl,
  });

// JST periods: local midnight on the 1st is 15:00Z on the previous day.
const ranges = {
  "2026-12": { start: "2026-11-30T15:00:00Z", end: "2026-12-31T14:59:59Z" },
  "2026-11": { start: "2026-10-31T15:00:00Z", end: "2026-11-30T14:59:59Z" },
};

const request = (userId: string, month: keyof typeof ranges, state = "PENDING") => ({
  id: `${userId}-${month}`,
  owner: { userId },
  dateRange: ranges[month],
  status: { state },
});

const page = (...requests: readonly unknown[]) =>
  jsonResponse(requests.map((approvalRequest) => ({ approvalRequest })));

const input = { workspaceId: "w1", userId: "u1", month: "2026-12" };

const listUrl = (status: string, pageNumber: number) =>
  `https://api.clockify.me/api/v1/workspaces/w1/approval-requests?page=${pageNumber}&page-size=200&status=${status}&sort-column=START&sort-order=DESCENDING`;

const requestedUrls = (fetchImpl: ReturnType<typeof vi.fn<FetchLike>>) =>
  fetchImpl.mock.calls.map(([url]) => url);

describe("monthly approval requests", () => {
  it("reads the month of a period start in any time zone", () => {
    expect(monthOfPeriodStart("2026-11-30T10:00:00Z")).toBe("2026-12");
    expect(monthOfPeriodStart("2026-12-01T00:00:00Z")).toBe("2026-12");
    expect(monthOfPeriodStart("2026-12-01T12:00:00Z")).toBe("2026-12");
    expect(monthOfPeriodStart("2026-12-31T15:00:00Z")).toBe("2027-01");
  });

  it("follows pages until the user's request is found", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page(request("u2", "2026-12")))
      .mockResolvedValueOnce(page(request("u1", "2026-12")));

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap()?.id).toBe("u1-2026-12");
    expect(requestedUrls(fetchImpl)).toEqual([listUrl("PENDING", 1), listUrl("PENDING", 2)]);
  });

  it("searches approved requests and stops at older or empty pages", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page(request("u1", "2026-11")))
      .mockResolvedValueOnce(page());

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(requestedUrls(fetchImpl)).toEqual([listUrl("PENDING", 1), listUrl("APPROVED", 1)]);
  });

  it("rereads pages when a request may have slipped across a page boundary", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page(request("u2", "2026-12")))
      // Another request left the list, so ours moved to page 1 before page 2 was read.
      .mockResolvedValueOnce(page(request("u2", "2026-11")))
      .mockResolvedValueOnce(page(request("u1", "2026-12")));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrapErr().message).toBe("2026-12 is already submitted (PENDING).");
    expect(requestedUrls(fetchImpl)).toEqual([
      listUrl("PENDING", 1),
      listUrl("PENDING", 2),
      listUrl("PENDING", 1),
    ]);
  });

  it("accepts a submission response containing raw control characters", async () => {
    const body = JSON.stringify({ ...request("u1", "2026-12"), note: "a#b" }).replace(
      "#",
      String.fromCharCode(1),
    );
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(new Response(body, { status: 201 }));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap().id).toBe("u1-2026-12");
    expect(result._unsafeUnwrap().note).toBe("a b");
  });

  it("keeps control characters that JSON allows", async () => {
    const note = `a${String.fromCharCode(0x85)}b`;
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValue(page({ ...request("u1", "2026-12"), note }));

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap()?.note).toBe(note);
  });

  it("ignores requests shorter than a month", async () => {
    const weekly = {
      ...request("u1", "2026-12"),
      dateRange: { start: "2026-11-30T15:00:00Z", end: "2026-12-07T14:59:59Z" },
    };
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockImplementation(async (url) => (String(url).includes("page=1&") ? page(weekly) : page()));

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap()).toBeUndefined();
  });

  it("parses responses containing raw control characters", async () => {
    const body = JSON.stringify([
      { approvalRequest: request("u1", "2026-12"), entries: [{ description: "a#b" }] },
    ]).replace("#", String.fromCharCode(1));
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(new Response(body));

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap()?.id).toBe("u1-2026-12");
  });

  it("submits a month that is not submitted yet", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(jsonResponse(request("u1", "2026-12"), 201));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrap().status.state).toBe("PENDING");
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://api.clockify.me/api/v1/workspaces/w1/approval-requests",
      expect.objectContaining({
        method: "POST",
        body: '{"period":"MONTHLY","periodStart":"2026-12-01T00:00:00Z"}',
      }),
    );
  });

  it("does not send a month that is already submitted", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page(request("u1", "2026-12", "APPROVED")));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrapErr().message).toBe("2026-12 is already submitted (APPROVED).");
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method == null)).toBe(true);
  });

  it("does not send when the status cannot be read", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValue(jsonResponse({ message: "Access Denied" }, 403));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrapErr().message).toBe(
      "Clockify HTTP 403: /workspaces/w1/approval-requests Access Denied",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports why Clockify rejected a submission", async () => {
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(jsonResponse({ message: "No time or expenses in this period." }, 400));

    const result = await submitMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrapErr().message).toBe(
      "Clockify HTTP 400: /workspaces/w1/approval-requests No time or expenses in this period.",
    );
  });

  it("omits the detail when the error body is not JSON", async () => {
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(new Response("oops", { status: 500 }));

    const result = await findMonthlyApprovalRequest(clientWithFetch(fetchImpl), input);

    expect(result._unsafeUnwrapErr().message).toBe(
      "Clockify HTTP 500: /workspaces/w1/approval-requests",
    );
  });
});
