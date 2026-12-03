import * as fs from 'fs';
import * as path from 'path';
import * as core from '@actions/core';
import * as github from '@actions/github';
import {
    exec
} from '@actions/exec';
import {
    setupUpmCli
} from './upm-cli';
import {
    getLfsConfigOverrides,
    findFilesWithoutLfsAttributes,
    materializeLfsFiles
} from './git-lfs';

async function globPaths(pattern: string): Promise<string[]> {
    const results: string[] = [];

    for await (const match of fs.promises.glob(pattern.split('\\').join('/'), { cwd: process.cwd() })) {
        results.push(path.resolve(process.cwd(), match));
    }

    return results;
}
const main = async () => {
    try {
        const githubToken = (core.getInput('github-token', { required: false }) || process.env.GITHUB_TOKEN || '').trim();

        if (githubToken.length === 0) {
            throw new Error('GitHub token is required to create a release. Please ensure your workflow enables permissions for GITHUB_TOKEN or pass a personal access token.');
        }

        const octokit = github.getOctokit(githubToken);
        const organizationId: string = (
            core.getInput('organization-id', { required: false }) ||
            process.env.UNITY_ORGANIZATION_ID ||
            process.env.UNITY_ORG_ID ||
            ''
        ).trim();

        if (organizationId.length === 0) {
            throw new Error('Organization id is required. Pass the `organization-id` input or set `UNITY_ORGANIZATION_ID` or `UNITY_ORG_ID`.');
        }

        process.env.UNITY_ORGANIZATION_ID = organizationId;
        core.setSecret(organizationId);

        const serviceAccountKeyId = (
            core.getInput('upm-service-account-key-id', { required: false }) ||
            process.env.UPM_SERVICE_ACCOUNT_KEY_ID ||
            ''
        ).trim();

        if (serviceAccountKeyId.length === 0) {
            throw new Error('UPM service account key id is required. Pass the `upm-service-account-key-id` input or set `UPM_SERVICE_ACCOUNT_KEY_ID`.');
        }

        process.env.UPM_SERVICE_ACCOUNT_KEY_ID = serviceAccountKeyId;
        core.setSecret(serviceAccountKeyId);

        const serviceAccountKeySecret = (
            core.getInput('upm-service-account-key-secret', { required: false }) ||
            process.env.UPM_SERVICE_ACCOUNT_KEY_SECRET ||
            ''
        ).trim();

        if (serviceAccountKeySecret.length === 0) {
            throw new Error('UPM service account key secret is required. Pass the `upm-service-account-key-secret` input or set `UPM_SERVICE_ACCOUNT_KEY_SECRET`.');
        }

        process.env.UPM_SERVICE_ACCOUNT_KEY_SECRET = serviceAccountKeySecret;
        core.setSecret(serviceAccountKeySecret);

        let releaseNotes: string = core.getInput('release-notes', { required: false });
        let tags: Map<string, string> = new Map<string, string>();

        core.startGroup(`fetching git info...`);
        try {
            await git(['config', 'user.name', 'github-actions[bot]']);
            await git(['config', 'user.email', 'github-actions[bot]@users.noreply.github.com']);
            await git(['fetch', 'origin']);
            await git(['fetch', '--tags', '--force']);
            tags = await getTags();
        } finally {
            core.endGroup();
        }

        let packageName = '';
        let packageVersion = '';
        let packageJsonPath = core.getInput('package-json', { required: false }) || `**/Packages/**/package.json`;

        const packageJsonFiles = await globPaths(packageJsonPath);

        if (packageJsonFiles.length === 0) {
            throw new Error('No package.json file found in the working directory or its subdirectories');
        }

        if (packageJsonFiles.length > 1) {
            throw new Error('Multiple package.json files found in the working directory or its subdirectories. Please ensure there is only one package.json file.');
        }

        packageJsonPath = packageJsonFiles[0];
        let packageDir = path.dirname(packageJsonPath);
        core.info(`Package directory: ${packageDir}`);

        if (!packageJsonPath) {
            throw new Error('package.json path is not specified.');
        }

        try {
            const stat = await fs.promises.stat(packageJsonPath);

            if (!stat.isFile()) {
                throw new Error('package.json is not a file.');
            }

            await fs.promises.access(packageJsonPath, fs.constants.R_OK);
        } catch (error) {
            throw new Error('package.json file not found or is not readable.');
        }

        var packageJsonContent = fs.readFileSync(packageJsonPath, { encoding: 'utf-8' });
        var packageJson = JSON.parse(packageJsonContent);
        packageName = packageJson.name;
        packageVersion = packageJson.version;
        const isPreview = packageJson.version.includes('-pre');

        const lastTag = Array.from(tags.keys()).pop() || '';

        // a push that doesn't bump the version has nothing to release
        // check every tag, the semver map above leaves out prerelease tags like 1.2.3-pre.1
        const existingTags = (await git(['tag', '--list'])).split('\n').map(tag => tag.trim()).filter(tag => tag !== '');

        if (existingTags.includes(packageVersion)) {
            core.warning(`No version change detected: tag ${packageVersion} for ${packageName} already exists, skipping the release. Bump the package version to release a new one.`);
            return;
        }

        // a draft release has no tag until it's published, so a second push would otherwise draft the same version again
        const releases = await octokit.paginate(octokit.rest.repos.listReleases, {
            ...github.context.repo,
            per_page: 100
        });
        const existingRelease = releases.find(release => release.tag_name === packageVersion);

        if (existingRelease) {
            core.warning(`No version change detected: a ${existingRelease.draft ? 'draft ' : ''}release for ${packageName} ${packageVersion} already exists (${existingRelease.html_url}), skipping the release. Bump the package version to release a new one.`);
            return;
        }

        core.info(`Generating Release for ${packageName} ${packageVersion}...`);

        const workspace = process.env.GITHUB_WORKSPACE;

        if (!workspace) {
            throw new Error('GITHUB_WORKSPACE is not set. This action must run inside a GitHub Actions job with a checkout step.');
        }

        const relativeWorkspace = path.relative(workspace, packageDir).split(path.sep).join('/');
        const splitUpmBranch = core.getInput('split-upm-branch', { required: false }) || 'upm';
        const wantsSplit = splitUpmBranch.toLowerCase() !== 'none' && relativeWorkspace.length > 0;

        if (wantsSplit && relativeWorkspace.startsWith('..')) {
            throw new Error(
                `Package directory must be inside GITHUB_WORKSPACE for subtree split (resolved "${relativeWorkspace}" from "${packageDir}").`
            );
        }

        // don't split if the branch is set to 'none' (case insensitive) or if the workspace is the package dir
        const split = wantsSplit;
        let commitish = '';
        let lfsConfigOverrides: string[] = [];

        if (split) {
            // the split commit has no root .lfsconfig, keep its settings for the LFS downloads below
            lfsConfigOverrides = await getLfsConfigOverrides(workspace);
            core.startGroup(`UPM subtree split...`);
            try {
                await git(['subtree', 'split', '--prefix', relativeWorkspace, '-b', splitUpmBranch]);
                await git(['push', '-u', 'origin', splitUpmBranch, '--force']);
                commitish = (await git(['rev-parse', splitUpmBranch])).trim();
                // skip the LFS smudge filter here, LFS files are downloaded below
                await git(['checkout', commitish], false, { GIT_LFS_SKIP_SMUDGE: '1' });
            } finally {
                core.endGroup();
            }
            packageJsonPath = path.join(workspace, 'package.json');
            packageDir = workspace;
        } else {
            commitish = (github.context.sha || await git(['rev-parse', 'HEAD'])).trim();
        }

        core.info(`Using target commit ${commitish} for the release.`);

        const lfsFiles = await materializeLfsFiles(packageDir, lfsConfigOverrides);

        if (lfsFiles.length > 0) {
            core.info(`Downloaded ${lfsFiles.length} Git LFS file(s) into the package.`);

            if (split) {
                const withoutRules = await findFilesWithoutLfsAttributes(packageDir, lfsFiles);

                if (withoutRules.length > 0) {
                    const list = withoutRules.map(file => path.relative(packageDir, file).split(path.sep).join('/')).join('\n');
                    core.warning(`The ${splitUpmBranch} branch has Git LFS files that no .gitattributes in the package marks with LFS, so installing it from a git url gets pointer files. Add LFS rules for them to a .gitattributes in the package folder:\n${list}`);
                }
            }
        }

        if (!releaseNotes) {
            const commitMessage: string = (await git(['log', '-1', '--pretty=%B', commitish])).trim();
            releaseNotes = commitMessage;

            const releaseNotesLines = releaseNotes.split('\n');
            // escape packageName and packageVersion for use in RegExp
            const escapeForRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pkgNameEsc = escapeForRegExp(packageName);
            const pkgVerEsc = escapeForRegExp(packageVersion);
            // allow optional parentheses around the PR number like "(#2)" or "#2"
            const firstLineRegex = new RegExp(`^${pkgNameEsc}\\s+v?${pkgVerEsc}\\s*(?:\\(|)\\#(\\d+)(?:\\)|)$`);
            let prNumber = '';
            const firstLineMatch = releaseNotesLines[0]?.match(firstLineRegex);

            if (firstLineMatch) {
                prNumber = firstLineMatch[1];
                releaseNotesLines.shift();
                releaseNotes = releaseNotesLines.join('\n').trim();
            }

            let actor = '';

            if (prNumber.length > 0) {
                let pr: any | null = null;
                try {
                    const { data } = await octokit.rest.pulls.get({
                        owner: github.context.repo.owner,
                        repo: github.context.repo.repo,
                        pull_number: parseInt(prNumber)
                    });
                    pr = data;
                } catch (error) {
                    core.warning(`Failed to get PR #${prNumber} details: ${error}`);
                }
                actor = pr?.user?.login;
            }

            if (!actor || actor.length === 0) {
                actor = process.env.GITHUB_ACTOR || github.context.actor;
            }

            const prInfo = prNumber ? ` in #${prNumber}` : '';
            let finalReleaseNotes = `## What's Changed\n- ${packageName} ${packageVersion} by @${actor}${prInfo}\n`;

            if (releaseNotes.length > 0) {
                const formatted = releaseNotes.split('\n').map(line => {
                    const trimmed = line.trimEnd();
                    if (trimmed.length === 0) { return ''; }

                    const leadingWhitespace = trimmed.match(/^\s*/)?.[0] ?? '';
                    const content = trimmed.slice(leadingWhitespace.length);
                    const hasBullet = /^[-*+]\s+/.test(content);
                    const normalized = hasBullet ? content : `- ${content}`;

                    return `  ${leadingWhitespace}${normalized}`;
                }).join('\n');
                finalReleaseNotes += formatted;
            }

            if (lastTag.length > 0) {
                finalReleaseNotes += `\n\n**Full Changelog**: https://github.com/${github.context.repo.owner}/${github.context.repo.repo}/compare/${lastTag}...${packageVersion}`;
            } else {
                finalReleaseNotes += `\n\n**Full Changelog**: https://github.com/${github.context.repo.owner}/${github.context.repo.repo}/commits/${packageVersion}`;
            }
            releaseNotes = finalReleaseNotes;
        }

        core.startGroup(`----- Release Notes -----`);
        core.info(releaseNotes);
        core.endGroup();

        const outputDir = process.env.RUNNER_TEMP;

        if (!outputDir) {
            throw new Error('RUNNER_TEMP is not set; cannot determine output directory for the signed package.');
        }

        const upmCliVersion = core.getInput('upm-cli-version', { required: false }) || 'latest';
        let upmCliPath = '';

        core.startGroup(`Setting up UPM CLI...`);
        try {
            upmCliPath = await setupUpmCli(upmCliVersion);
        } finally {
            core.endGroup();
        }

        const packDestination = path.join(outputDir, `upm-release-${Date.now()}`);
        const packArgs: string[] = [];

        if (core.isDebug()) {
            packArgs.push('--log-level', '5', '--console-log-level', '5');
        }

        packArgs.push('pack', packageDir, '--organization-id', organizationId, '--destination', packDestination);
        // quoted, exec parses the tool path as a command line
        await exec(`"${upmCliPath}"`, packArgs);

        const tgzFiles = await globPaths(path.join(packDestination, '*.tgz'));

        if (tgzFiles.length === 0) {
            throw new Error('Signed .tgz file not found in the output directory');
        }

        const signedTgzPath = tgzFiles[0];
        core.info(`Signed package created at ${signedTgzPath}`);

        let releaseTitle = core.getInput('release-title', { required: false }) || `${packageName} ${packageVersion}`;

        const { data: release } = await octokit.rest.repos.createRelease({
            owner: github.context.repo.owner,
            repo: github.context.repo.repo,
            tag_name: packageVersion,
            name: releaseTitle,
            body: releaseNotes,
            generate_release_notes: false,
            target_commitish: commitish,
            prerelease: isPreview,
            draft: true
        });
        core.info(`Release created: ${release.html_url}`);

        const { data: asset } = await octokit.rest.repos.uploadReleaseAsset({
            owner: github.context.repo.owner,
            repo: github.context.repo.repo,
            release_id: release.id,
            name: path.basename(signedTgzPath),
            data: fs.readFileSync(signedTgzPath) as unknown as string,
            headers: {
                'content-type': 'application/tar+gzip',
                'content-length': fs.statSync(signedTgzPath).size
            }
        });

        core.info(`Release asset uploaded: ${asset.browser_download_url}`);

        const artifactPath = path.resolve(signedTgzPath);
        core.setOutput('artifact-path', artifactPath);
    } catch (error) {
        core.setFailed(error instanceof Error ? error : `${error}`);
    }
}

main();

/**
 * Get the list of valid SemVer tags and their parent sha
 * @returns Map of tags and their parent sha
 */
async function getTags(): Promise<Map<string, string>> {
    const semverRegex = /^v?\d+\.\d+\.\d+$/;
    const tags = (await git(['tag', '--list', `--sort=version:refname`])).split('\n').filter(tag => tag.trim() !== '').filter(tag => semverRegex.test(tag));
    const tagMap = new Map<string, string>();
    for (let i = 0; i < tags.length; i++) {
        const tag = tags[i];
        tagMap.set(tag, await getParentSha(tag));
    }
    return tagMap;
}

/**
 * Get the parent sha of a ref
 * @param ref Ref to get parent sha for
 * @returns Parent sha
 */
async function getParentSha(ref: string): Promise<string> {
    return (await git(['rev-parse', '--verify', `${ref}^{}`])).trim();
}

/**
 * Run a git command
 * @param params Git command parameters
 * @returns Git command output
 */
async function git(params: string[], warnOnError: boolean = false, env?: { [key: string]: string }): Promise<string> {
    let output: string = '';
    let error: string = '';
    const exitCode = await exec('git', params, {
        env: env ? { ...process.env, ...env } as { [key: string]: string } : undefined,
        listeners: {
            stdout: (data: Buffer) => {
                output += data.toString();
            },
            stderr: (data: Buffer) => {
                error += data.toString();
            }
        }
    });
    if (exitCode !== 0) {
        throw new Error(error);
    }
    if (error && warnOnError) {
        core.warning(error);
    }
    return output;
}
