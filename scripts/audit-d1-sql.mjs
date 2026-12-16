#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const sourceRoots = ['apps/web/src', 'packages', 'workers', 'scripts'];
const excluded =
	/(^|\/)(tests?|__tests__|dist|build|coverage|node_modules|\.svelte-kit|benchmarks?)(\/|$)|\.(test|spec)\.[^.]+$/;

async function sourceFiles(directory) {
	const entries = await readdir(directory, { withFileTypes: true });
	const found = [];
	for (const entry of entries) {
		const path = resolve(directory, entry.name);
		const rel = relative(root, path).replaceAll('\\', '/');
		if (excluded.test(rel)) continue;
		if (entry.isDirectory()) found.push(...(await sourceFiles(path)));
		else if (
			/\.(tsx?|[cm]?jsx?|svelte)$/.test(entry.name) &&
			!entry.name.includes('benchmark') &&
			entry.name !== 'audit-d1-sql.mjs'
		)
			found.push(path);
	}
	return found;
}

async function migrations(db) {
	const files = (await readdir(resolve(root, 'migrations')))
		.filter((file) => /^\d+.*\.sql$/.test(file))
		.sort();
	const failures = [];
	for (const file of files) {
		try {
			db.exec(await readFile(resolve(root, 'migrations', file), 'utf8'));
		} catch (error) {
			failures.push({ file, error: String(error.message) });
		}
	}
	return { applied: files.length - failures.length, failures };
}

function literal(node, depth = 0) {
	if (depth > 20) return undefined;
	const resolveValue = (expression) => literal(expression, depth + 1);
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (ts.isIdentifier(node)) {
		let symbol = checker.getSymbolAtLocation(node);
		if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
		const decl = symbol?.valueDeclaration;
		if (
			decl &&
			ts.isVariableDeclaration(decl) &&
			decl.initializer &&
			decl.parent.flags & ts.NodeFlags.Const
		)
			return resolveValue(decl.initializer);
	}
	if (ts.isTemplateExpression(node)) {
		let text = node.head.text;
		for (const span of node.templateSpans) {
			const value = resolveValue(span.expression);
			if (value === undefined) return undefined;
			text += value + span.literal.text;
		}
		return text;
	}
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const left = resolveValue(node.left),
			right = resolveValue(node.right);
		return left === undefined || right === undefined ? undefined : left + right;
	}
	if (
		ts.isParenthesizedExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isTypeAssertionExpression(node)
	)
		return resolveValue(node.expression);
	return undefined;
}

function risk(sql, plan) {
	const upper = sql.toUpperCase();
	const details = plan.map(({ detail }) => detail);
	const scan = details.filter((detail) => /^SCAN\b/i.test(detail));
	const tempSort = details.some((detail) => /USE TEMP B-TREE FOR ORDER BY/i.test(detail));
	const correlated = details.some((detail) => detail.includes('CORRELATED'));
	return {
		scan,
		tempSort,
		correlated,
		write: /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i.test(upper)
	};
}

const db = new DatabaseSync(':memory:');
const migration = await migrations(db);
const files = (
	await Promise.all(sourceRoots.map((path) => sourceFiles(resolve(root, path))))
).flat();
const entries = [];
const program = ts.createProgram(files, {
	allowJs: true,
	noLib: true,
	types: [],
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	module: ts.ModuleKind.ESNext
});
const checker = program.getTypeChecker();
for (const file of files) {
	const source = await readFile(file, 'utf8');
	const ast =
		program.getSourceFile(file) ?? ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const points = [];
	function find(node) {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.name.text === 'prepare'
		) {
			const sql = node.arguments[0] ? literal(node.arguments[0]) : undefined;
			points.push({ node, sql });
		}
		ts.forEachChild(node, find);
	}
	find(ast);
	for (const { node, sql } of points) {
		const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
		const inLoop = !!ts.findAncestor(
			node,
			(parent) =>
				ts.isIterationStatement(parent, false) ||
				(ts.isCallExpression(parent) &&
					ts.isPropertyAccessExpression(parent.expression) &&
					['map', 'forEach', 'flatMap'].includes(parent.expression.name.text))
		);
		const base = { file: relative(root, file), line, inLoop };
		if (
			!sql ||
			!/^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|PRAGMA)\b/i.test(sql)
		) {
			entries.push({
				...base,
				unresolved: true,
				source: source
					.slice(
						node.arguments[0]?.getStart() ?? node.getStart(),
						node.arguments[0]?.getEnd() ?? node.getEnd()
					)
					.slice(0, 180)
			});
			continue;
		}
		try {
			const plan = db
				.prepare(`EXPLAIN QUERY PLAN ${sql}`)
				.all()
				.map(({ detail }) => ({ detail }));
			entries.push({ ...base, sql: sql.replace(/\s+/g, ' ').trim(), plan, risk: risk(sql, plan) });
		} catch (error) {
			entries.push({
				...base,
				unresolved: true,
				source: sql.slice(0, 180),
				error: String(error.message).slice(0, 180)
			});
		}
	}
}
const unresolved = entries.filter((entry) => entry.unresolved);
const ranked = entries
	.filter((entry) => entry.risk)
	.sort(
		(a, b) =>
			Number(b.risk.scan.length > 0) - Number(a.risk.scan.length > 0) ||
			Number(b.risk.tempSort) - Number(a.risk.tempSort)
	);
process.stdout.write(
	JSON.stringify(
		{
			migrations: migration,
			filesScanned: files.length,
			statements: entries.length,
			explainable: entries.length - unresolved.length,
			unresolvedCount: unresolved.length,
			unresolved,
			risks: ranked,
			summary: {
				loopSites: entries.filter((entry) => entry.inLoop).length,
				upserts: ranked.filter((entry) => /ON CONFLICT.*DO UPDATE/i.test(entry.sql)).length,
				scanPlans: entries.filter((entry) => entry.risk?.scan.length).length,
				tempSorts: entries.filter((entry) => entry.risk?.tempSort).length,
				correlatedSubqueries: entries.filter((entry) => entry.risk?.correlated).length,
				writes: entries.filter((entry) => entry.risk?.write).length
			}
		},
		null,
		2
	)
);

if (migration.failures.length) process.exitCode = 1;
