export default {
    fetch: () =>
        Response.json(
            { error: "This site has no server. Self-host Uptime Kit to use the app." },
            { status: 404 },
        ),
};
