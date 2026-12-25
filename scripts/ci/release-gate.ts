/** Lets a release start only from a commit on main whose newest CI and supply chain runs are green. */
const WORKFLOWS = ["ci.yml", "supply-chain.yml"];
// A run of a pull request does not count: a fork can change the workflow that it runs, and can name its branch main.
const TRUSTED_EVENTS = ["push", "schedule", "workflow_dispatch"];
const POLL_MS = Number(process.env.GATE_POLL_SECONDS ?? 10) * 1000;
const LIMIT_MS = Number(process.env.GATE_LIMIT_SECONDS ?? 1200) * 1000;
// GitHub needs a moment to start the runs of a new commit.
const POLLS_WITHOUT_A_RUN = 12;
const ERRORS_IN_A_ROW = 5;

type Run = {
    event: string;
    head_branch: string | null;
    run_number: number;
    status: string;
    conclusion: string | null;
    html_url: string;
};

const {
    GITHUB_API_URL: api,
    GITHUB_REF: ref,
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: sha,
    GH_TOKEN,
} = process.env;

function stop(reason: string): never {
    console.error(`::error title=The release did not start::${reason}`);
    process.exit(1);
}

async function newestRun(workflow: string): Promise<Run | undefined> {
    const response = await fetch(
        `${api}/repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=100`,
        {
            headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${GH_TOKEN}`,
            },
            signal: AbortSignal.timeout(30_000),
        },
    );
    if (!response.ok)
        throw new Error(`GitHub answered ${response.status} for the runs of ${workflow}`);
    const { workflow_runs } = (await response.json()) as { workflow_runs: Run[] };
    return workflow_runs
        .filter((run) => run.head_branch === "main" && TRUSTED_EVENTS.includes(run.event))
        .sort((a, b) => b.run_number - a.run_number)[0];
}

async function waitForGreen(workflow: string, deadline: number) {
    let polls = 0;
    let errors = 0;
    let waitingFor = "";
    while (true) {
        polls++;
        try {
            const run = await newestRun(workflow);
            errors = 0;
            if (run?.status === "completed") {
                if (run.conclusion === "success")
                    return console.log(`${workflow} passed: ${run.html_url}`);
                stop(
                    `${workflow} ended as "${run.conclusion}" for ${sha}: ${run.html_url} Fix it on main, or run its failed jobs again. Then start the release again.`,
                );
            }
            if (!run && polls >= POLLS_WITHOUT_A_RUN)
                stop(
                    `${workflow} has no run on main for ${sha}. Start one with "gh workflow run ${workflow} --ref main", then start the release again.`,
                );
            waitingFor = run ? `${run.html_url} (${run.status})` : `${workflow} to start`;
        } catch (error) {
            if (++errors >= ERRORS_IN_A_ROW)
                stop(`Could not read the state of ${workflow}: ${(error as Error).message}.`);
            waitingFor = `GitHub: ${(error as Error).message}`;
        }
        if (Date.now() + POLL_MS > deadline)
            stop(
                `${workflow} was not done after ${Math.round(LIMIT_MS / 60_000)} minutes, still waiting for ${waitingFor}. Start the release again when it is.`,
            );
        console.log(`Waiting for ${waitingFor}`);
        await Bun.sleep(POLL_MS);
    }
}

if (ref !== "refs/heads/main") stop(`A release starts from main, not from ${ref}.`);
const deadline = Date.now() + LIMIT_MS;
for (const workflow of WORKFLOWS) await waitForGreen(workflow, deadline);

export {};
