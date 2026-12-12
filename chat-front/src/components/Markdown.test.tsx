import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Markdown from "./Markdown";

function html(text: string, props: Partial<Parameters<typeof Markdown>[0]> = {}): string {
  const { container } = render(<Markdown text={text} {...props} />);
  return (container.firstElementChild as HTMLElement).innerHTML;
}

describe("Markdown blocks", () => {
  it("splits paragraphs on blank lines and keeps single line breaks inside one", () => {
    const { container } = render(<Markdown text={"First line\nsecond line\n\nNext paragraph"} />);
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.textContent).toBe("First line\nsecond line");
    expect(paragraphs[1]!.textContent).toBe("Next paragraph");
  });

  it("renders unordered and ordered lists, keeping the first number", () => {
    const { container } = render(<Markdown text={"- one\n- two\n* three\n\n3. third\n4. fourth"} />);
    const ul = container.querySelector("ul")!;
    expect([...ul.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one", "two", "three"]);
    const ol = container.querySelector("ol")!;
    expect(ol.getAttribute("start")).toBe("3");
    expect([...ol.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["third", "fourth"]);
  });

  it("joins an indented continuation line onto its list item", () => {
    const { container } = render(<Markdown text={"- first\n  still first\n- second"} />);
    expect([...container.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["first still first", "second"]);
  });

  it("renders fenced code verbatim, without interpreting markdown or markup inside it", () => {
    const { container } = render(<Markdown text={"Before\n```ts\nconst a = **1**;\n<b>x</b>\n```\nAfter"} />);
    const pre = container.querySelector("pre")!;
    expect(pre.textContent).toBe("const a = **1**;\n<b>x</b>");
    expect(pre.querySelector("strong")).toBeNull();
    expect(pre.querySelector("b")).toBeNull();
    expect(container.querySelectorAll("p").length).toBe(2);
  });

  it("renders headings as labelled heading text", () => {
    render(<Markdown text={"## Decisions\nFiling moves to Friday"} />);
    expect(screen.getByRole("heading", { name: "Decisions" })).toBeInTheDocument();
  });
});

describe("Markdown inline", () => {
  it("renders bold, italic and inline code, including nesting", () => {
    const { container } = render(<Markdown text={"A **bold *and italic*** word, _emphasis_ and `code **not bold**`."} />);
    expect(container.querySelector("strong")!.textContent).toBe("bold and italic");
    expect(container.querySelector("strong em")!.textContent).toBe("and italic");
    expect([...container.querySelectorAll("em")].map((e) => e.textContent)).toContain("emphasis");
    expect(container.querySelector("code")!.textContent).toBe("code **not bold**");
    expect(container.textContent).toBe("A bold and italic word, emphasis and code **not bold**.");
  });

  it("leaves arithmetic, snake_case and lone markers as plain text", () => {
    const { container } = render(<Markdown text={"2 * 3 * 4 and my_var_name and a ** b"} />);
    expect(container.querySelector("em")).toBeNull();
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toBe("2 * 3 * 4 and my_var_name and a ** b");
  });

  it("links only http and https, opened in a new tab without an opener", () => {
    render(<Markdown text={"See [the docs](https://example.test/a?b=1) and [plain](http://example.test)."} />);
    const links = screen.getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.test/a?b=1", "http://example.test/"]);
    for (const a of links) {
      expect(a).toHaveAttribute("target", "_blank");
      expect(a).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("shows links with any other scheme as the text that was written", () => {
    const text = "[click](javascript:alert(1)) [x](data:text/html,hi) [y](/relative) [z](mailto:a@b.c)";
    const { container } = render(<Markdown text={text} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe(text);
  });

  it("renders raw HTML in the input as text, never as elements", () => {
    const text = '<img src=x onerror="alert(1)"> <script>alert(2)</script> <b>bold?</b> &amp;';
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toBe(text);
  });
});

describe("Markdown citations", () => {
  it("turns citation markers into buttons that report their number", () => {
    const onCitation = vi.fn();
    render(<Markdown text={"Filing moves to Friday [1], confirmed later [2, 3]."} onCitation={onCitation} />);
    const chips = screen.getAllByRole("button");
    expect(chips.map((c) => c.getAttribute("aria-label"))).toEqual(["Source 1", "Source 2", "Source 3"]);
    fireEvent.click(chips[2]!);
    expect(onCitation).toHaveBeenCalledWith(3);
  });

  it("only treats the listed source numbers as citations", () => {
    const { container } = render(<Markdown text={"Yes [1], but [7] is not a source."} onCitation={() => {}} citationRefs={[1, 2]} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(container.textContent).toContain("[7] is not a source");
  });

  it("leaves markers as text without a handler, and never reads a numeric link label as a citation", () => {
    const first = render(<Markdown text={"Answer [1]."} />);
    expect(first.container.textContent).toBe("Answer [1].");
    expect(screen.queryByRole("button")).toBeNull();
    first.unmount();

    render(<Markdown text={"See [1](https://example.test)"} onCitation={() => {}} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link")).toHaveTextContent("1");
  });
});

describe("Markdown while streaming", () => {
  it("renders every prefix of a document without throwing", () => {
    const full =
      "## Summary\nThe **filing** moves to *Friday* [1]. See `motion.docx` and [the plan](https://example.test/plan).\n\n" +
      "1. Draft\n2. Review\n\n```js\nconst x = `a`;\n```\n- last **item";
    for (let end = 0; end <= full.length; end++) {
      const prefix = full.slice(0, end);
      const { unmount } = render(<Markdown text={prefix} streaming onCitation={() => {}} />);
      unmount();
      const final = render(<Markdown text={prefix} />);
      final.unmount();
    }
  });

  it("treats an unclosed bold run as bold so it does not restyle when the closing marker arrives", () => {
    const open = html("The **filing dead", { streaming: true });
    const closed = html("The **filing dead**", { streaming: true });
    expect(open).toContain("<strong");
    expect(open).not.toContain("*");
    expect(open).toBe(closed);
  });

  it("hides a marker that has only just arrived at the end of the text", () => {
    expect(html("Done *", { streaming: true })).not.toContain("*");
    expect(html("Done **", { streaming: true })).not.toContain("*");
    expect(html("Run `", { streaming: true })).not.toContain("`");
    // ...and shows it once the text is complete
    expect(html("Done **")).toContain("**");
  });

  it("treats an unclosed code span and an unclosed fence as code", () => {
    expect(html("Run `npm te", { streaming: true })).toMatch(/<code[^>]*>npm te<\/code>/);
    const { container } = render(<Markdown text={"Steps:\n```sh\nnpm test\nnpm run bu"} streaming />);
    expect(container.querySelector("pre")!.textContent).toBe("npm test\nnpm run bu");
  });

  it("shows a link's label while its address is still arriving", () => {
    const { container } = render(<Markdown text={"Read [the plan](https://exam"} streaming />);
    expect(container.textContent).toBe("Read the plan");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("keeps unclosed markers literal once the text is final", () => {
    const { container } = render(<Markdown text={"A **dangling marker and `one tick"} />);
    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector("code")).toBeNull();
    expect(container.textContent).toBe("A **dangling marker and `one tick");
  });
});
