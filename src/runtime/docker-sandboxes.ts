import { randomUUID } from 'node:crypto';
import { isAbsolute, posix } from 'node:path';
import { DockerSandbox, type DockerSandboxOptions } from '@mastra/docker';
import { z } from 'zod';
import { SCRATCH_ROOT, TMP_ROOT } from './docker-scratch/helper.js';
import { DOCKER_WORKSPACE_DIRECTORY, type DockerSandboxProfile } from '../shared/docker-sandboxes.js';

export { CHAT_SANDBOX_SETTING, chatSandboxSelection } from './sandbox-backends/selection.js';

const text = z.string().refine((value) => !value.includes('\0'), 'NUL characters are unsupported');
const hostPath = text.refine(isAbsolute, 'Use an absolute host path');
const containerPath = text
    .refine((value) => value.startsWith('/'), 'Use an absolute container path')
    .transform((value) => posix.normalize(value).replace(/\/$/u, '') || '/')
    .refine(
        (value) =>
            value !== '/' &&
            value !== DOCKER_WORKSPACE_DIRECTORY &&
            !value.startsWith(`${DOCKER_WORKSPACE_DIRECTORY}/`),
        'The container root and /workspace are reserved',
    );

function pathsOverlap(path: string, root: string): boolean {
    const target = posix.normalize(path).replace(/\/$/u, '') || '/';

    return target === root || target.startsWith(`${root}/`) || root.startsWith(`${target}/`) || target === '/';
}

function conflictsWithPrivateTmp(target: string): boolean {
    return pathsOverlap(target, TMP_ROOT) || pathsOverlap(target, '/proc');
}

export const dockerSandboxProfileSchema = z
    .object({
        id: z.uuid(),
        name: z.string().trim().min(1),
        image: z.string().trim().regex(/^\S+$/u, 'Enter a Docker image name without spaces').pipe(text),
        mounts: z.array(z.object({ source: hostPath, target: containerPath, readOnly: z.boolean() })),
        env: z.record(
            z.string().regex(/^[a-zA-Z_]\w*$/u, 'Invalid environment variable name'),
            text.refine((value) => !/[\r\n]/u.test(value), 'Use single-line environment variable values'),
        ),
        privateTmpVolume: z.boolean().optional(),
        memoryMiB: z
            .number()
            .int()
            .min(6)
            .max(Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2))
            .optional(),
        cpus: z
            .number()
            .min(0.01)
            .max(Math.floor(Number.MAX_SAFE_INTEGER / 100_000))
            .optional(),
        pidsLimit: z.number().int().positive().optional(),
    })
    .superRefine(({ mounts, privateTmpVolume }, context) => {
        if (new Set(mounts.map(({ target }) => target)).size !== mounts.length) {
            context.addIssue({ code: 'custom', message: 'Mount targets must be unique within a profile' });
        }

        if (privateTmpVolume && mounts.some(({ target }) => conflictsWithPrivateTmp(target))) {
            context.addIssue({ code: 'custom', message: 'Private /tmp conflicts with a bind mount at /tmp or /proc.' });
        }
    });

export const dockerSandboxSettingsSchema = z
    .object({
        profiles: z.array(dockerSandboxProfileSchema),
        assignments: z.array(z.object({ workspacePath: hostPath, profileId: z.uuid() })),
    })
    .superRefine(({ profiles, assignments }, context) => {
        const ids = new Set(profiles.map(({ id }) => id));

        if (ids.size !== profiles.length) {
            context.addIssue({ code: 'custom', message: 'Profile IDs must be unique' });
        }

        if (new Set(assignments.map(({ workspacePath }) => workspacePath)).size !== assignments.length) {
            context.addIssue({ code: 'custom', message: 'A workspace can have only one sandbox profile' });
        }

        if (assignments.some(({ profileId }) => !ids.has(profileId))) {
            context.addIssue({ code: 'custom', message: 'Every workspace assignment must refer to a saved profile' });
        }
    });

function conflictsWithScratch(target: string): boolean {
    return pathsOverlap(target, SCRATCH_ROOT) || pathsOverlap(target, '/proc');
}

export class HarnessDockerSandbox extends DockerSandbox {
    public constructor(
        options: DockerSandboxOptions,
        public readonly scratchProvisioned: boolean,
        public readonly privateTmpProvisioned: boolean,
    ) {
        super(options);
    }
}

export function createDockerSandbox(
    workspacePath: string,
    profile: DockerSandboxProfile,
    defaultScratchTemp = false,
): HarnessDockerSandbox {
    // Existing custom mounts remain valid, but a conflict means scratch cannot
    // be safely provisioned. Never replace /tmp or an explicit profile mount.
    const scratch = !profile.mounts.some(({ target }) => conflictsWithScratch(target));
    const privateTmp = profile.privateTmpVolume === true;

    if (privateTmp && profile.mounts.some(({ target }) => conflictsWithPrivateTmp(target))) {
        throw new Error('Private /tmp conflicts with a bind mount at /tmp or /proc.');
    }

    const sandbox = new HarnessDockerSandbox(
        {
            id: `htp-${randomUUID()}`,
            image: profile.image,
            workingDirectory: DOCKER_WORKSPACE_DIRECTORY,
            mounts: [
                { type: 'bind', source: workspacePath, target: DOCKER_WORKSPACE_DIRECTORY },
                ...profile.mounts.map((mount) => ({ type: 'bind' as const, ...mount })),
                // Empty Source asks Docker for an anonymous volume. Copy-up is
                // enabled so the image's existing /tmp contents are preserved.
                ...(privateTmp ? [{ type: 'volume' as const, source: '', target: TMP_ROOT }] : []),
            ],
            env: scratch && defaultScratchTemp && !privateTmp ? { TMPDIR: SCRATCH_ROOT, ...profile.env } : profile.env,
            tmpfs: scratch ? { [SCRATCH_ROOT]: 'rw,nosuid,nodev,noexec,size=64m,mode=1777' } : undefined,
            capDrop: scratch || privateTmp ? ['SYS_ADMIN'] : undefined,
            memory: profile.memoryMiB === undefined ? undefined : profile.memoryMiB * 1024 ** 2,
            cpuPeriod: profile.cpus === undefined ? undefined : 100_000,
            cpuQuota: profile.cpus === undefined ? undefined : Math.round(profile.cpus * 100_000),
            pidsLimit: profile.pidsLimit,
            securityOpt: ['no-new-privileges:true'],
            timeout: 600_000,
        },
        scratch,
        privateTmp,
    );
    const spawn = sandbox.processes.spawn.bind(sandbox.processes);
    sandbox.processes.spawn = (command, options) =>
        spawn(command, {
            ...options,
            cwd: options?.cwd ? posix.resolve(DOCKER_WORKSPACE_DIRECTORY, options.cwd) : undefined,
        });

    return sandbox;
}
