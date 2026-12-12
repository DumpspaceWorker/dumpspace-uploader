const ENGINE_FILES = {
	'Unity-Engine': {
		required: ['ClassesInfo.json', 'EnumsInfo.json', 'OffsetsInfo.json', 'StructsInfo.json'],
		optional: ['FunctionsInfo.json'],
	},
	'Unreal-Engine-3': {
		required: ['ClassesInfo.json', 'EnumsInfo.json', 'OffsetsInfo.json', 'StructsInfo.json'],
		optional: ['FunctionsInfo.json'],
	},
	'Unreal-Engine-4': {
		required: ['ClassesInfo.json', 'EnumsInfo.json', 'OffsetsInfo.json', 'StructsInfo.json'],
		optional: ['FunctionsInfo.json'],
	},
	'Unreal-Engine-5': {
		required: ['ClassesInfo.json', 'EnumsInfo.json', 'OffsetsInfo.json', 'StructsInfo.json'],
		optional: ['FunctionsInfo.json'],
	},
	'Source-Engine': {
		required: ['ClassesInfo.json', 'OffsetsInfo.json', 'InterfacesInfo.json'],
		optional: ['StructsInfo.json', 'EnumsInfo.json', 'FunctionsInfo.json'],
	},
};

const EXTRA_FILES = ['image.jpg', 'UEDumper.toml', 'UEDumper.lua'];

const PLATFORMS = ['Steam', 'Epic', 'Xbox', 'Official', 'Android', 'iOS'];

const MAX_FILE_SIZE = 25 * 1024 * 1024;
const MAX_UPLOAD_SIZE = 90 * 1024 * 1024;
const STORAGE_TIME = 24 * 60 * 60;
const MAX_GAME_LENGTH = 100;
const UPLOADER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,38}$/;
const FORBIDDEN_CHARACTERS = /[<>:"\\|?*/\x00-\x1f]/;
const RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL']);

for (let index = 1; index <= 9; index++) {
	RESERVED_NAMES.add('COM' + index);
	RESERVED_NAMES.add('LPT' + index);
}

const UPLOAD_ID_PATTERN = /^[0-9a-f-]{36}$/;

class RequestError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

function json(body, status = 200) {
	return Response.json(body, {
		status,
		headers: { 'Access-Control-Allow-Origin': '*' },
	});
}

function manifestKey(uploadId) {
	return 'uploads/' + uploadId + '/upload.json';
}

function fileKey(uploadId, fileName) {
	return 'uploads/' + uploadId + '/files/' + fileName;
}

async function readManifest(env, uploadId) {
	if (!UPLOAD_ID_PATTERN.test(uploadId)) throw new RequestError(404, 'Unknown upload.');

	const manifest = await env.UPLOADS.get(manifestKey(uploadId), { type: 'json' });
	if (!manifest) throw new RequestError(404, 'Unknown upload.');

	return manifest;
}

async function writeManifest(env, manifest) {
	await env.UPLOADS.put(manifestKey(manifest.id), JSON.stringify(manifest), { expirationTtl: STORAGE_TIME });
}

async function checkRateLimit(limiter, key) {
	const { success } = await limiter.limit({ key });
	if (!success) throw new RequestError(429, 'Too many requests, try again in a minute.');
}

function checkGameName(game) {
	if (typeof game !== 'string' || !game || game.length > MAX_GAME_LENGTH) {
		throw new RequestError(400, 'The game name has to be 1 to ' + MAX_GAME_LENGTH + ' characters.');
	}

	const forbiddenCharacter = game.match(FORBIDDEN_CHARACTERS);
	if (forbiddenCharacter) throw new RequestError(400, 'The game name can\'t contain "' + forbiddenCharacter[0] + '".');

	if (game.endsWith(' ') || game.endsWith('.') || game.startsWith('.')) {
		throw new RequestError(400, 'The game name can\'t start with a period or end with a space or period.');
	}

	if (RESERVED_NAMES.has(game.split('.')[0].toUpperCase())) {
		throw new RequestError(400, 'The game name "' + game + '" is reserved on Windows.');
	}
}

function checkUploadRequest(body) {
	if (!body || typeof body !== 'object') throw new RequestError(400, 'The request body has to be a JSON object.');

	const { engine, platform, uploader, files } = body;
	const game = typeof body.game === 'string' ? body.game.trim().replace(/\s+/g, '-') : body.game;

	checkGameName(game);

	const engineFiles = ENGINE_FILES[engine];
	if (!engineFiles) throw new RequestError(400, 'Unknown engine. Use one of: ' + Object.keys(ENGINE_FILES).join(', ') + '.');

	if (!PLATFORMS.includes(platform)) throw new RequestError(400, 'Unknown platform. Use one of: ' + PLATFORMS.join(', ') + '.');

	if (typeof uploader !== 'string' || !UPLOADER_PATTERN.test(uploader)) {
		throw new RequestError(400, 'The uploader name has to be 2 to 39 letters, numbers, spaces, dots, dashes or underscores.');
	}

	if (!Array.isArray(files) || !files.length) throw new RequestError(400, 'No files were listed.');

	const allowedFiles = [...engineFiles.required, ...engineFiles.optional, ...EXTRA_FILES];
	const fileSizes = {};
	let uploadSize = 0;

	for (const file of files) {
		const name = file && file.name;
		const size = file && file.size;

		if (!allowedFiles.includes(name)) throw new RequestError(400, 'Unknown file "' + name + '". Allowed files: ' + allowedFiles.join(', ') + '.');

		if (name in fileSizes) throw new RequestError(400, name + ' is listed twice.');

		if (!Number.isInteger(size) || size <= 0 || size > MAX_FILE_SIZE) {
			throw new RequestError(400, name + ' has to be between 1 byte and ' + MAX_FILE_SIZE / 1024 / 1024 + ' MB compressed.');
		}

		fileSizes[name] = size;
		uploadSize += size;
	}

	if (uploadSize > MAX_UPLOAD_SIZE) throw new RequestError(400, 'The upload is larger than ' + MAX_UPLOAD_SIZE / 1024 / 1024 + ' MB compressed.');

	const missingFiles = engineFiles.required.filter((name) => !(name in fileSizes));
	if (missingFiles.length) throw new RequestError(400, 'Missing files: ' + missingFiles.join(', ') + '.');

	return { game, engine, platform, uploader, files: fileSizes };
}

async function createUpload(request, env, clientAddress) {
	await checkRateLimit(env.UPLOAD_LIMITER, clientAddress);

	const body = await request.json().catch(() => null);
	const uploadRequest = checkUploadRequest(body);

	const uploadId = crypto.randomUUID();
	const origin = new URL(request.url).origin;

	const manifest = {
		id: uploadId,
		...uploadRequest,
		clientAddress,
		createdAt: Date.now(),
		status: 'waiting-for-files',
		message: 'Waiting for the files.',
	};

	await writeManifest(env, manifest);

	const fileUrls = Object.fromEntries(
		Object.keys(uploadRequest.files).map((name) => [name, origin + '/uploads/' + uploadId + '/files/' + name]),
	);

	return json({ id: uploadId, files: fileUrls, submit: origin + '/uploads/' + uploadId + '/submit' }, 201);
}

async function storeFile(request, env, uploadId, fileName) {
	const manifest = await readManifest(env, uploadId);

	if (manifest.status !== 'waiting-for-files') throw new RequestError(409, 'This upload was already submitted.');

	const expectedSize = manifest.files[fileName];
	if (!expectedSize) throw new RequestError(404, fileName + ' isn\'t part of this upload.');

	const contentLength = Number(request.headers.get('Content-Length'));
	if (contentLength !== expectedSize) {
		throw new RequestError(400, fileName + ' has to be sent with a Content-Length of ' + expectedSize + ' bytes.');
	}

	if (!request.body) throw new RequestError(400, fileName + ' is empty.');

	await env.UPLOADS.put(fileKey(uploadId, fileName), request.body, {
		expirationTtl: STORAGE_TIME,
		metadata: { size: contentLength },
	});

	return json({ stored: fileName });
}

async function dispatchUpload(env, uploadId) {
	const response = await fetch('https://api.github.com/repos/' + env.UPLOADER_REPOSITORY + '/dispatches', {
		method: 'POST',
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: 'Bearer ' + env.GITHUB_TOKEN,
			'User-Agent': 'dumpspace-uploader',
			'X-GitHub-Api-Version': '2022-11-28',
		},
		body: JSON.stringify({ event_type: 'dumpspace-upload', client_payload: { id: uploadId } }),
	});

	if (!response.ok) throw new Error('GitHub dispatch failed with HTTP ' + response.status + ': ' + (await response.text()));
}

async function submitUpload(env, uploadId, clientAddress) {
	await checkRateLimit(env.UPLOAD_LIMITER, clientAddress);

	const manifest = await readManifest(env, uploadId);

	if (manifest.status !== 'waiting-for-files') throw new RequestError(409, 'This upload was already submitted.');

	const storedFiles = await Promise.all(
		Object.entries(manifest.files).map(async ([name, size]) => {
			const storedFile = await env.UPLOADS.getWithMetadata(fileKey(uploadId, name), { type: 'stream' });

			if (storedFile.value) await storedFile.value.cancel();

			return storedFile.metadata && storedFile.metadata.size === size ? null : name;
		}),
	);

	const missingFiles = storedFiles.filter(Boolean);
	if (missingFiles.length) throw new RequestError(409, 'These files haven\'t been uploaded yet: ' + missingFiles.join(', ') + '.');

	manifest.status = 'queued';
	manifest.message = 'Waiting for GitHub to open the pull request.';
	manifest.submittedAt = Date.now();

	await writeManifest(env, manifest);

	try {
		await dispatchUpload(env, uploadId);
	} catch (error) {
		manifest.status = 'failed';
		manifest.message = 'The upload couldn\'t be handed to GitHub. Try again later.';

		await writeManifest(env, manifest);

		console.error(error);

		throw new RequestError(502, manifest.message);
	}

	return json(publicStatus(manifest), 202);
}

function publicStatus(manifest) {
	return {
		id: manifest.id,
		game: manifest.game,
		engine: manifest.engine,
		platform: manifest.platform,
		uploader: manifest.uploader,
		status: manifest.status,
		message: manifest.message,
		pullRequest: manifest.pullRequest || null,
	};
}

function checkActionSecret(request, env) {
	if (request.headers.get('Authorization') !== 'Bearer ' + env.ACTION_SECRET) throw new RequestError(401, 'Unauthorized.');
}

async function readFileForAction(env, uploadId, fileName) {
	const storedFile = await env.UPLOADS.getWithMetadata(fileKey(uploadId, fileName), { type: 'stream' });
	if (!storedFile.value) throw new RequestError(404, fileName + ' isn\'t stored.');

	return new Response(storedFile.value, {
		headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(storedFile.metadata.size) },
	});
}

async function deleteFilesForAction(env, uploadId) {
	const manifest = await readManifest(env, uploadId);

	await Promise.all(Object.keys(manifest.files).map((name) => env.UPLOADS.delete(fileKey(uploadId, name))));

	return json({ deleted: Object.keys(manifest.files) });
}

async function updateStatusFromAction(request, env, uploadId) {
	const manifest = await readManifest(env, uploadId);
	const update = await request.json();

	manifest.status = update.status;
	manifest.message = update.message;

	if (update.pullRequest) manifest.pullRequest = update.pullRequest;

	await writeManifest(env, manifest);

	return json(publicStatus(manifest));
}

async function route(request, env) {
	const url = new URL(request.url);
	const parts = url.pathname.split('/').filter(Boolean);
	const clientAddress = request.headers.get('CF-Connecting-IP') || 'unknown';

	if (request.method === 'OPTIONS') {
		return new Response(null, {
			headers: {
				'Access-Control-Allow-Origin': '*',
				'Access-Control-Allow-Methods': 'GET, POST, PUT',
				'Access-Control-Allow-Headers': 'Content-Type',
			},
		});
	}

	if (parts[0] === 'internal') {
		checkActionSecret(request, env);

		const [, , uploadId, action, fileName] = parts;

		if (request.method === 'GET' && parts.length === 3) return json(await readManifest(env, uploadId));

		if (request.method === 'GET' && action === 'files') return readFileForAction(env, uploadId, fileName);

		if (request.method === 'DELETE' && action === 'files' && parts.length === 4) return deleteFilesForAction(env, uploadId);

		if (request.method === 'POST' && action === 'status') return updateStatusFromAction(request, env, uploadId);

		throw new RequestError(404, 'Not found.');
	}

	if (parts[0] !== 'uploads') return json({ service: 'dumpspace-uploader', docs: 'https://github.com/' + env.UPLOADER_REPOSITORY });

	await checkRateLimit(env.REQUEST_LIMITER, clientAddress);

	const [, uploadId, action, fileName] = parts;

	if (request.method === 'POST' && parts.length === 1) return createUpload(request, env, clientAddress);

	if (request.method === 'GET' && parts.length === 2) return json(publicStatus(await readManifest(env, uploadId)));

	if (request.method === 'PUT' && action === 'files' && parts.length === 4) return storeFile(request, env, uploadId, fileName);

	if (request.method === 'POST' && action === 'submit' && parts.length === 3) return submitUpload(env, uploadId, clientAddress);

	throw new RequestError(404, 'Not found.');
}

export default {
	async fetch(request, env) {
		try {
			return await route(request, env);
		} catch (error) {
			if (error instanceof RequestError) return json({ error: error.message }, error.status);

			console.error(error);

			return json({ error: 'Something went wrong on the server.' }, 500);
		}
	},
};
