export default {
    fetch: () =>
        Response.json(
            { error: "This site has no server. Self-host Wakebird to use the app." },
            { status: 404 },
        ),
};
