import readline from "node:readline";

export async function promptText(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(question, resolve);
    });
    return answer.trim();
  } finally {
    rl.close();
  }
}

export async function promptPassword(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return promptText(question);
  }

  process.stdout.write(question);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let password = "";

  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: string | Buffer): void => {
        const data = typeof chunk === "string" ? chunk : chunk.toString("utf8");

        for (const char of data) {
          if (char === "\n" || char === "\r" || char === "\u0004") {
            process.stdin.off("data", onData);
            process.stdout.write("\n");
            resolve();
            return;
          }
          if (char === "\u0003") {
            process.stdin.off("data", onData);
            process.stdout.write("\n");
            reject(new Error("Cancelled"));
            return;
          }
          if (char === "\u007f" || char === "\b") {
            if (password.length > 0) {
              password = password.slice(0, -1);
              process.stdout.write("\b \b");
            }
            continue;
          }
          password += char;
          process.stdout.write("*");
        }
      };

      process.stdin.on("data", onData);
    });
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  return password.trim();
}
