// 本地模拟 SMTP 服务器（仅隔离测试用，禁止对公网监听）。
//
// 实现 nodemailer 实际用到的 SMTP 子集：EHLO/HELO、AUTH PLAIN、
// AUTH LOGIN、MAIL FROM、RCPT TO、DATA、RSET、NOOP、QUIT。
// 捕获的邮件保存在内存 messages 数组中，供测试断言收件人、主题与正文。
// 它只能证明 SMTP 协议交互正确，不证明真实服务商送达、
// SPF/DKIM/DMARC 或退信处理。
import net from "node:net";

/**
 * @param {{ user?: string, password?: string }} [options]
 *   设置 user/password 后要求 AUTH 且校验凭据；不设置则不宣告 AUTH。
 * @returns {Promise<{ server: import("node:net").Server, port: number,
 *   messages: Array<{ mailFrom: string, rcptTo: string[], data: string,
 *   authenticatedUser: string | null }>, close: () => Promise<void> }>}
 */
export function createMockSmtpServer(options = {}) {
  const messages = [];
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    let inData = false;
    let dataLines = [];
    let mailFrom = "";
    let rcptTo = [];
    let authenticatedUser = null;
    let authStage = null; // "plain" | "login-user" | "login-pass"
    let pendingUser = "";

    const send = (line) => socket.write(`${line}\r\n`);
    send("220 mock-smtp.local ESMTP ready");

    function finishData() {
      messages.push({
        mailFrom,
        rcptTo: [...rcptTo],
        data: dataLines.join("\n"),
        authenticatedUser,
      });
      mailFrom = "";
      rcptTo = [];
      dataLines = [];
      send(`250 2.0.0 Ok: queued as mock-${messages.length}`);
    }

    function checkAuth(user, password) {
      if (user === options.user && password === options.password) {
        authenticatedUser = user;
        send("235 2.7.0 Authentication successful");
      } else {
        send("535 5.7.8 Authentication credentials invalid");
      }
    }

    function handleLine(line) {
      if (inData) {
        if (line === ".") {
          inData = false;
          finishData();
        } else {
          // 还原 dot-stuffing
          dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        }
        return;
      }
      if (authStage === "plain") {
        authStage = null;
        const decoded = Buffer.from(line.trim(), "base64").toString("utf8");
        const [, user = "", password = ""] = decoded.split("\0");
        checkAuth(user, password);
        return;
      }
      if (authStage === "login-user") {
        pendingUser = Buffer.from(line.trim(), "base64").toString("utf8");
        authStage = "login-pass";
        send("334 UGFzc3dvcmQ6"); // "Password:"
        return;
      }
      if (authStage === "login-pass") {
        authStage = null;
        const password = Buffer.from(line.trim(), "base64").toString("utf8");
        checkAuth(pendingUser, password);
        return;
      }

      const [commandRaw, ...rest] = line.split(" ");
      const command = commandRaw.toUpperCase();
      const arg = rest.join(" ");
      switch (command) {
        case "EHLO":
        case "HELO": {
          const extensions = ["250-mock-smtp.local greets you", "250-8BITMIME"];
          if (options.user) extensions.push("250-AUTH PLAIN LOGIN");
          extensions.push("250 SIZE 10485760");
          for (const ext of extensions) send(ext);
          break;
        }
        case "AUTH": {
          const [mechanismRaw, initial] = arg.split(" ");
          const mechanism = (mechanismRaw ?? "").toUpperCase();
          if (!options.user) {
            send("502 5.5.1 AUTH not available");
          } else if (mechanism === "PLAIN") {
            if (initial) {
              const decoded = Buffer.from(initial, "base64").toString("utf8");
              const [, user = "", password = ""] = decoded.split("\0");
              checkAuth(user, password);
            } else {
              authStage = "plain";
              send("334 ");
            }
          } else if (mechanism === "LOGIN") {
            if (initial) {
              pendingUser = Buffer.from(initial, "base64").toString("utf8");
              authStage = "login-pass";
              send("334 UGFzc3dvcmQ6");
            } else {
              authStage = "login-user";
              send("334 VXNlcm5hbWU6"); // "Username:"
            }
          } else {
            send("504 5.5.4 Unrecognized authentication type");
          }
          break;
        }
        case "MAIL": {
          if (options.user && !authenticatedUser) {
            send("530 5.7.0 Authentication required");
            break;
          }
          mailFrom = arg.replace(/^FROM:\s*/i, "").trim();
          rcptTo = [];
          send("250 2.1.0 Ok");
          break;
        }
        case "RCPT": {
          if (!mailFrom) {
            send("503 5.5.1 Need MAIL command first");
            break;
          }
          rcptTo.push(arg.replace(/^TO:\s*/i, "").trim());
          send("250 2.1.5 Ok");
          break;
        }
        case "DATA": {
          if (!mailFrom || rcptTo.length === 0) {
            send("503 5.5.1 Need MAIL and RCPT first");
            break;
          }
          inData = true;
          dataLines = [];
          send("354 End data with <CR><LF>.<CR><LF>");
          break;
        }
        case "RSET":
          mailFrom = "";
          rcptTo = [];
          send("250 2.0.0 Ok");
          break;
        case "NOOP":
          send("250 2.0.0 Ok");
          break;
        case "QUIT":
          send("221 2.0.0 Bye");
          socket.end();
          break;
        default:
          send("502 5.5.2 Command not recognized");
      }
    }

    socket.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleLine(line);
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // 只监听回环地址，隔离测试不对外暴露。
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        messages,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
