import { describe, expect, it } from "vitest";
import { matrixHtml } from "../src/matrix/html.js";

describe("the HTML form of a message", () => {
  it("renders a Markdown table as a table (the clients' Markdown view needs it)", () => {
    const html = matrixHtml("| slot | what |\n| --- | --- |\n| w1 | a |\n| w2 | b |")!;
    expect(html).toBe("<table><thead><tr><th>slot</th><th>what</th></tr></thead><tbody><tr><td>w1</td><td>a</td></tr><tr><td>w2</td><td>b</td></tr></tbody></table>");
  });

  it("renders fenced code, headings, lists, bold, inline code and links", () => {
    expect(matrixHtml("```sh\ncargo test\n```")).toContain('<pre><code class="language-sh">cargo test</code></pre>');
    expect(matrixHtml("## Plan")).toBe("<h2>Plan</h2>");
    expect(matrixHtml("- one\n- two")).toBe("<ul><li>one</li><li>two</li></ul>");
    expect(matrixHtml("1. one\n2. two")).toBe("<ol><li>one</li><li>two</li></ol>");
    expect(matrixHtml("**bold** and `x < y`")).toBe("<p><strong>bold</strong> and <code>x &lt; y</code></p>");
    expect(matrixHtml("[doc](https://example.org/a)")).toBe('<p><a href="https://example.org/a">doc</a></p>');
  });

  it("turns a mention id into a matrix.to link (a pill), not bare text", () => {
    const html = matrixHtml("@owner:swarm.shinaoka | a |\n| --- | --- |\n| 1 | 2 |", ["@owner:swarm.shinaoka"])!;
    expect(html).toContain('<a href="https://matrix.to/#/@owner:swarm.shinaoka">@owner:swarm.shinaoka</a>');
  });

  it("escapes HTML in the body, and returns undefined for a plain sentence", () => {
    expect(matrixHtml("a <b> & c")).toBeUndefined();
    expect(matrixHtml("use **<b>**")).toBe("<p>use <strong>&lt;b&gt;</strong></p>");
    expect(matrixHtml("plain text, nothing to render.")).toBeUndefined();
  });
});
