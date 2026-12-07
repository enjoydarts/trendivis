import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const localAnalysisResultLimit = 10_000_000;

export interface LocalAnalysisImage {
	host: string;
	id: string;
}

function dockerEnvironment(host?: string) {
	const env = { ...process.env };
	delete env.ANALYSIS_WORKER_KEY;
	if (host) {
		delete env.DOCKER_HOST;
		delete env.DOCKER_CONTEXT;
	}
	return env;
}

async function dockerMetadata(args: string[], host?: string) {
	try {
		const { stdout } = await execute('docker', args, {
			env: dockerEnvironment(host),
			encoding: 'utf8',
			timeout: 10_000,
			maxBuffer: 16_384
		});
		return stdout.trim();
	} catch {
		throw new Error('Could not inspect the local Docker configuration or analysis image.');
	}
}

export async function resolveLocalAnalysisImage(image: string): Promise<LocalAnalysisImage> {
	if (!/^[\w][\w.:/@-]{0,255}$/.test(image)) throw new Error('Use a valid local Docker image.');
	const host =
		(!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
		(await dockerMetadata(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']));
	const socket = /^unix:\/\/\/[^\r\n]+$|^npipe:\/\/\/\/\.\/pipe\/[^/\r\n]+$/;
	if (!socket.test(host)) throw new Error('Historical replay requires a local Docker socket.');
	const id = await dockerMetadata(
		['--host', host, 'image', 'inspect', '--format', '{{.Id}}', image],
		host
	);
	if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('Could not pin the local analysis image.');
	return { host, id };
}

export function calculateLocalAnalysis(
	input: unknown,
	image: string | LocalAnalysisImage,
	signal?: AbortSignal
): Promise<unknown> {
	const args = typeof image === 'string' ? [] : ['--host', image.host];
	return new Promise((resolve, reject) => {
		const docker = execFile(
			'docker',
			[
				...args,
				'run',
				'--rm',
				'--pull=never',
				'--network',
				'none',
				'-i',
				typeof image === 'string' ? image : image.id,
				'python',
				'-m',
				'engine.batch_runner'
			],
			{
				env: dockerEnvironment(typeof image === 'string' ? undefined : image.host),
				signal,
				timeout: 240_000,
				maxBuffer: localAnalysisResultLimit,
				encoding: 'utf8'
			},
			(error, stdout) => {
				if (error) {
					reject(new Error('Offline Python computation failed. Check the local analysis image.'));
					return;
				}
				try {
					resolve(JSON.parse(stdout));
				} catch {
					reject(new Error('Offline Python returned invalid JSON.'));
				}
			}
		);
		if (!docker.stdin) {
			reject(new Error('Offline Python input is unavailable.'));
			return;
		}
		docker.stdin.on('error', reject);
		docker.stdin.end(JSON.stringify(input));
	});
}
