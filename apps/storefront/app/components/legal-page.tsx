export function LegalPage({ title, text }: { title: string; text: string }) {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return (
    <main className="page-shell narrow">
      <section className="panel">
        <h1>{title}</h1>
        {blocks.map((block, i) => {
          if (block.startsWith("## ")) return <h2 key={i}>{block.slice(3)}</h2>;
          if (block.startsWith("### ")) return <h3 key={i}>{block.slice(4)}</h3>;
          const lines = block.split("\n");
          if (lines.every((l) => l.startsWith("- ") || /^\d+\. /.test(l))) {
            return (
              <ul key={i}>
                {lines.map((l, j) => (
                  <li key={j}>{l.replace(/^- /, "").replace(/^\d+\. /, "")}</li>
                ))}
              </ul>
            );
          }
          return <p key={i}>{block}</p>;
        })}
      </section>
    </main>
  );
}
