/** Stops an import; the message is shown to the user. */
export class ImportFileError extends Error {}

export class DamagedFileError extends ImportFileError {
	constructor() {
		super('The uploaded file is damaged or incomplete, so the import stopped early. Statements before the damaged part may already have been run.');
	}
}
