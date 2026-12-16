const NAMED = /<!-- query: ([a-z0-9-]+) -->\n```sql\n([\s\S]*?)\n```/g;
const FENCE = /^```sql$/gm;

/**
 * The SQL blocks of a Markdown document, by name. Each block is a fenced `sql` block right after
 * a `<!-- query: name -->` line. Throws when a `sql` block has no name or a name is used twice,
 * so every block of the document is reachable by its tests.
 */
export function documentedQueries(markdown: string): Map<string, string> {
	const queries = new Map<string, string>();
	for (const [, name, sql] of markdown.matchAll(NAMED)) {
		if (name === undefined || sql === undefined) continue;
		if (queries.has(name)) throw new Error(`query ${name} is documented twice`);
		queries.set(name, sql);
	}
	const fences = markdown.match(FENCE)?.length ?? 0;
	if (fences !== queries.size) {
		throw new Error(
			`${fences - queries.size} sql blocks have no <!-- query: name --> line`,
		);
	}
	return queries;
}
