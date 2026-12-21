import Demo from "@/components/landing/Demo";
import Features from "@/components/landing/Features";
import Header from "@/components/landing/Header";
import Hero from "@/components/landing/Hero";
import Installation from "@/components/landing/Installation";
import Index from "@/pages/Index";
import NotFound from "@/pages/NotFound";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

const siteRoot = join(import.meta.dirname, "../..");

function expectPublicAsset(pathname: string) {
  expect(existsSync(join(siteRoot, "public", pathname)), pathname).toBe(true);
}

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
  expect(
    screen.getByText(/GitHub Copilot models in Claude Code and Codex/),
  ).toBeVisible();
  expect(screen.getByText(/reply from your phone with Podium/)).toBeVisible();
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

it("switches walkthrough screenshots without exposing a real approval or send action", () => {
  render(<Demo />);
  const steps = within(
    screen.getByRole("group", { name: /Walk through/ }),
  ).getAllByRole("button");
  const shots = ["activity", "inspect", "approve", "reply"];
  const instructions = screen.getByRole("status");
  expect(screen.getByRole("figure")).not.toHaveAttribute("aria-live");
  expect(steps).toHaveLength(shots.length);
  expect(steps[0]).toHaveAttribute("aria-pressed", "true");
  steps.forEach((step, i) => {
    fireEvent.click(step);
    expect(screen.getByRole("button", { pressed: true })).toBe(step);
    expect(instructions).not.toBeEmptyDOMElement();
    expect(step).toHaveTextContent(instructions.textContent!);
    const src = "/demo/" + shots[i] + ".webp";
    expect(screen.getByRole("img")).toHaveAttribute("src", src);
    expectPublicAsset(src);
  });
  expect(
    screen.getByRole("figure").querySelector("input,button,textarea"),
  ).toBeNull();
});

it("links to the published walkthrough files and social preview", () => {
  render(<Demo />);
  const html = new DOMParser().parseFromString(
    readFileSync(join(siteRoot, "index.html"), "utf8"),
    "text/html",
  );
  const card = html.querySelector<HTMLMetaElement>(
    'meta[property="og:image"]',
  )!;
  const twitter = html.querySelector<HTMLMetaElement>(
    'meta[name="twitter:image"]',
  )!;
  expect(twitter.content).toBe(card.content);
  expectPublicAsset(new URL(card.content).pathname);
  for (const [name, href] of [
    ["Desktop screenshot", "/demo/desktop.png"],
    ["12-second GIF", "/demo/handoff.gif"],
  ]) {
    expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
    expectPublicAsset(href);
  }
});

it("keeps model setup and Podium support distinct on both client pickers", () => {
  render(<Features />);
  expect(screen.getByText(/OpenAI, Anthropic and Gemini APIs/)).toBeVisible();
  expect(screen.getByText(/VS Code Command Palette/)).toBeVisible();
  const picker = screen.getByRole("combobox", { name: "Choose a client" });
  const options = within(picker).getAllByRole("option");
  expect(options).toHaveLength(7);
  for (const option of options) {
    const name = option.textContent!;
    fireEvent.click(screen.getByRole("button", { name }));
    expect(picker).toHaveDisplayValue(name);
    expect(screen.getByRole("heading", { name, level: 3 })).toBeVisible();
    const command = screen.queryByText(/Agent Maestro: Configure/);
    if (name === "GitHub Copilot") {
      expect(command).toBeNull();
      expect(screen.getByText(/Install the connector/)).toBeVisible();
    } else {
      expect(command).toHaveTextContent(
        "Agent Maestro: Configure " + name + " Settings",
      );
    }
  }
  fireEvent.change(picker, {
    target: {
      value: options
        .find((x) => x.textContent === "Gemini CLI")!
        .getAttribute("value"),
    },
  });
  expect(
    screen.getByRole("button", { name: "Gemini CLI", pressed: true }),
  ).toBeVisible();
  expect(screen.getByText(/doesn’t list Gemini CLI sessions/)).toBeVisible();
});

it("opens the demo from a direct link after the landing sections mount", () => {
  const url = window.location.href;
  const scroll = HTMLElement.prototype.scrollIntoView;
  const scrollIntoView = vi.fn();
  try {
    window.history.replaceState(null, "", "/#demo");
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    render(<Index />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(
      document.getElementById("demo"),
    );
  } finally {
    HTMLElement.prototype.scrollIntoView = scroll;
    window.history.replaceState(null, "", url);
  }
});

it("walks through phone setup in order and keeps the host reminder visible", () => {
  render(<Index />);
  const summary = screen.getByText("How do I connect my phone?");
  fireEvent.click(summary);
  const answer = within(summary.closest("details")!);
  const steps = answer.getAllByRole("listitem");
  expect(steps).toHaveLength(4);
  expect(steps[0]).toHaveTextContent("Agent Maestro: Set Up Podium Anywhere");
  expect(steps[1]).toHaveTextContent(/Admin API Key.*Private/);
  expect(steps[2]).toHaveTextContent(/QR code.*same GitHub account/);
  expect(steps[3]).toHaveTextContent("Enter your Admin API Key in Podium");
  expect(answer.getByText(/Keep your computer awake/)).toBeVisible();
});

it("links to each landing section and explains what a v2 upgrade changes", () => {
  render(<Index />);
  const navigation = screen.getByRole("navigation", { name: "Main" });
  for (const link of within(navigation).getAllByRole("link")) {
    const href = link.getAttribute("href")!;
    expect(href).toMatch(/^\/#/);
    expect(document.querySelector(href.slice(1))).toHaveAccessibleName();
  }
  fireEvent.click(screen.getByText(/What changes when I upgrade/));
  expect(screen.getByText(/retires the Roo and Cline task APIs/)).toBeVisible();
  expect(screen.getByText(/separate LLM key/)).toHaveTextContent(/Admin key/);
});

it("renders the 404 page with root-relative header links and a home link", () => {
  render(
    <MemoryRouter initialEntries={["/missing"]}>
      <NotFound />
    </MemoryRouter>,
  );
  expect(
    screen.getByRole("heading", { level: 1, name: "Page not found" }),
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Back to Agent Maestro" }),
  ).toHaveAttribute("href", "/");
  const navigation = screen.getByRole("navigation", { name: "Main" });
  for (const link of within(navigation).getAllByRole("link")) {
    expect(link.getAttribute("href")).toMatch(/^\/#/);
  }
});
