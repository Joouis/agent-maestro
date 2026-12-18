import Header from "@/components/landing/Header";
import Hero from "@/components/landing/Hero";
import Installation from "@/components/landing/Installation";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("names the compact GitHub link even with its text hidden", () => {
  render(<Header />);
  expect(
    screen.getByRole("link", { name: "Agent Maestro on GitHub" }),
  ).toHaveAttribute("href", "https://github.com/Joouis/agent-maestro/");
});

it("offers manual copy on rejection and announces success only after a write", async () => {
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(new Error("Denied"))
    .mockResolvedValueOnce(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  render(<Installation />);
  const button = screen.getByRole("button", {
    name: "Copy installation command",
  });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  await screen.findByText(/copy it manually/);
  expect(writeText).toHaveBeenCalledWith("ext install Joouis.agent-maestro");
  fireEvent.click(button);
  await screen.findByText("Installation command copied.");
});

it("introduces the proxy and Podium and keeps the setup example noninteractive", () => {
  render(<Hero />);
  expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName(
    "Your coding agents, in concert.",
  );
  expect(screen.getByText(/VS Code Command Palette/)).toBeVisible();
  expect(screen.getByText(/OpenAI, Anthropic and Gemini/)).toBeVisible();
  expect(screen.getByText(/Podium brings/)).toBeVisible();
  const preview = screen.getByRole("figure");
  for (const client of ["Claude Code", "Codex", "Gemini CLI"]) {
    expect(preview).toHaveTextContent(`Configure ${client} Settings`);
  }
  expect(preview).toHaveTextContent("Fix the login redirect loop");
  expect(preview.querySelector("code")).toHaveTextContent(
    /^pnpm test login\.test\.ts$/,
  );
  expect(preview.querySelector("button, input, a, [tabindex]")).toBeNull();
  expect(
    screen.getByRole("link", { name: "Install for VS Code" }),
  ).toHaveAttribute(
    "href",
    "https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro",
  );
  expect(screen.getByRole("link", { name: "Open VSX" })).toHaveAttribute(
    "href",
    "https://open-vsx.org/extension/Joouis/agent-maestro",
  );
  expect(screen.queryByRole("button")).toBeNull();
});
