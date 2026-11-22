// The public site on Cloudflare: the built page from dist/, with no server behind it.
// Server routes answer 404 here, so the page shows its public screens instead of waiting for an API.
export default {
    fetch: () =>
        Response.json(
            { error: "This site has no server. Self-host Uptime Kit to use the app." },
            { status: 404 },
        ),
};
