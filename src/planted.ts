import { exec } from "node:child_process";
import { createServer } from "node:http";

const apiKey = "b86cb4c18d500aa0896086427a68a44ed0cb89a0";
createServer((request, response) => {
    exec(`ls ${new URL(request.url!, "http://x").searchParams.get("dir")}`);
    response.end(apiKey.length.toString());
}).listen(1);
