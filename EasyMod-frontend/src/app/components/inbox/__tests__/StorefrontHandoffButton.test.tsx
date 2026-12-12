import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StorefrontHandoffButton } from "../StorefrontHandoffButton";

const api = vi.hoisted(() => ({
  create: vi.fn(),
  manage: vi.fn(),
  copy: vi.fn(),
}));

vi.mock("@/api/domains/storefront", () => ({
  createStorefrontHandoffRef: api.create,
  getStorefrontManage: api.manage,
}));

vi.mock("../../shell/useStorefrontEntitlement", () => ({
  useStorefrontEntitlement: () => true,
}));

vi.mock("../../storefront/storefrontUtils", () => ({
  copyTextToClipboard: api.copy,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("StorefrontHandoffButton", () => {
  beforeEach(() => {
    api.create.mockReset();
    api.manage.mockReset();
    api.copy.mockReset();
  });

  it("clears the previous conversation link and ignores a late response", async () => {
    const oldRef = deferred<{ code: string; expires_at: string }>();
    const oldManage = deferred<{ slug: string }>();
    api.create.mockReturnValueOnce(oldRef.promise);
    api.manage.mockReturnValueOnce(oldManage.promise);

    const view = render(<StorefrontHandoffButton conversationId="conversation-old" />);
    fireEvent.click(screen.getByTestId("storefront-handoff-issue"));

    view.rerender(<StorefrontHandoffButton conversationId="conversation-new" />);
    expect(screen.queryByTitle(/ctx=old-code/)).not.toBeInTheDocument();

    await act(async () => {
      oldRef.resolve({ code: "old-code-12345678", expires_at: "2030-01-01T00:00:00Z" });
      oldManage.resolve({ slug: "old-shop" });
      await Promise.resolve();
    });

    expect(screen.queryByTitle(/old-shop/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const newRef = deferred<{ code: string; expires_at: string }>();
    const newManage = deferred<{ slug: string }>();
    api.create.mockReturnValueOnce(newRef.promise);
    api.manage.mockReturnValueOnce(newManage.promise);
    fireEvent.click(screen.getByTestId("storefront-handoff-issue"));

    await act(async () => {
      newRef.resolve({ code: "new-code-12345678", expires_at: "2030-01-01T00:00:00Z" });
      newManage.resolve({ slug: "new-shop" });
      await Promise.resolve();
    });

    expect(screen.getByTitle(/new-shop/)).toHaveTextContent("new-shop");
    expect(screen.queryByTitle(/old-shop/)).not.toBeInTheDocument();
  });

  it("ignores a late clipboard result after the conversation changes", async () => {
    api.create.mockResolvedValue({ code: "new-code-12345678", expires_at: "2030-01-01T00:00:00Z" });
    api.manage.mockResolvedValue({ slug: "new-shop" });
    const copyResult = deferred<boolean>();
    api.copy.mockReturnValue(copyResult.promise);

    const view = render(<StorefrontHandoffButton conversationId="conversation-old" />);
    fireEvent.click(screen.getByTestId("storefront-handoff-issue"));
    await screen.findByTitle(/new-shop/);
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    view.rerender(<StorefrontHandoffButton conversationId="conversation-new" />);
    api.create.mockResolvedValue({ code: "fresh-code-12345678", expires_at: "2030-01-01T00:00:00Z" });
    api.manage.mockResolvedValue({ slug: "fresh-shop" });
    fireEvent.click(screen.getByTestId("storefront-handoff-issue"));
    await screen.findByTitle(/fresh-shop/);

    await act(async () => {
      copyResult.resolve(true);
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: "Copy link" })).toHaveAttribute("aria-pressed", "false");
  });
});
