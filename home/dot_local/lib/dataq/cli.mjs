import { DataqError, parseBoundedInt } from "./budget.mjs";
import { OUTPUT_FORMATS } from "./format.mjs";
import { INPUT_FORMATS } from "./input.mjs";

/**
 * Shared strict CLI option parser usable by outline, query, and sqlite commands.
 * Rejects --eval/-e and any unknown flag with structured DataqError (exitCode 2).
 */
export function parseCliArgs(argv, optionSpecs) {
	const values = {};
	const positionals = [];

	for (const [name, spec] of Object.entries(optionSpecs)) {
		if (spec.multiple) {
			values[name] = [];
		} else if (spec.type === "boolean") {
			values[name] = false;
		}
	}

	let endOfFlags = false;
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (endOfFlags || token === "-" || !token.startsWith("-")) {
			positionals.push(token);
			continue;
		}
		if (token === "--") {
			endOfFlags = true;
			continue;
		}
		if (token === "-h" || token === "--help") {
			values.help = true;
			continue;
		}

		let flagName = token;
		let inlineValue;
		const eqIdx = token.indexOf("=");
		if (token.startsWith("--") && eqIdx !== -1) {
			flagName = token.slice(0, eqIdx);
			inlineValue = token.slice(eqIdx + 1);
		}

		if (flagName === "--eval" || flagName === "-e") {
			throw new DataqError(
				"UNSUPPORTED_OPTION",
				"Arbitrary expression evaluation (--eval) is not supported; dataq is a declarative read-only CLI",
				{ flag: flagName },
				2,
			);
		}

		const spec = optionSpecs[flagName];
		if (!spec) {
			throw new DataqError(
				"INVALID_ARGUMENT",
				`Unknown option: ${flagName}`,
				{ flag: flagName },
				2,
			);
		}

		if (spec.type === "boolean") {
			if (inlineValue !== undefined) {
				throw new DataqError(
					"INVALID_ARGUMENT",
					`Option ${flagName} does not accept a value`,
					{ flag: flagName },
					2,
				);
			}
			values[flagName] = true;
			continue;
		}

		let val = inlineValue;
		if (val === undefined) {
			if (i + 1 >= argv.length) {
				throw new DataqError(
					"INVALID_ARGUMENT",
					`Option ${flagName} requires a value`,
					{ flag: flagName },
					2,
				);
			}
			i += 1;
			val = argv[i];
		}

		if (spec.multiple) {
			values[flagName].push(val);
		} else {
			values[flagName] = val;
		}
	}

	return { values, positionals };
}

export function requireSinglePositional(positionals, cmdName, { missingMsg, extraNoun, hint }) {
	if (positionals.length !== 1) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			positionals.length === 0
				? missingMsg
				: `${cmdName} accepts exactly one ${extraNoun}, got ${positionals.length}`,
			{ hint },
			2,
		);
	}
	return positionals[0];
}

export function parseInputFormat(raw) {
	const inputFormat = raw ?? "auto";
	if (!INPUT_FORMATS.has(inputFormat)) {
		throw new DataqError(
			"INVALID_ARGUMENT",
			`Unsupported --input-format: ${inputFormat}`,
			{ flag: "--input-format", allowed: [...INPUT_FORMATS] },
			2,
		);
	}
	return inputFormat;
}

export function parseOutputFormat(
	raw,
	{ allowed = OUTPUT_FORMATS, defaultFormat = "table", cmdName } = {},
) {
	const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
	const outputFormat = raw ?? defaultFormat;
	if (!allowedSet.has(outputFormat)) {
		const scope = cmdName ? ` for ${cmdName}` : "";
		throw new DataqError(
			"INVALID_ARGUMENT",
			`Unsupported --format${scope}: ${outputFormat}`,
			{ flag: "--format", allowed: [...allowedSet] },
			2,
		);
	}
	return outputFormat;
}

export function parseMaxBytes(raw, defaultMaxBytes) {
	return raw !== undefined ? parseBoundedInt(raw, "--max-bytes") : defaultMaxBytes;
}
