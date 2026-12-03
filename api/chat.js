
const MAX_HISTORY = 20;
const MAX_FILE_SIZE = 3 * 1024 * 1024;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });

function extractText(data) {
  if (typeof data === "string") return data;
  if (data?.result) return extractText(data.result);
  if (data?.response) return extractText(data.response);
  if (data?.message) return extractText(data.message);

  if (Array.isArray(data?.content)) {
    return data.content
      .filter(item => item.type === "text")
      .map(item => item.text)
      .join("\n");
  }

  if (Array.isArray(data?.output)) {
    return data.output
      .flatMap(item => item.content || [])
      .filter(item => item.type === "output_text")
      .map(item => item.text)
      .join("\n");
  }

  return "";
}

function decodeDataURL(value) {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(value || "");
  if (!match) throw new Error("Format file tidak valid.");

  return {
    mime: match[1],
    base64: match[2]
  };
}

async function callAzbry(messages) {
  const last = messages[messages.length - 1];

  if (typeof last.content !== "string") {
    throw new Error("Azbry hanya digunakan untuk pesan teks.");
  }

  const response = await fetch(
    "https://api.azbry.com/api/ai/claude",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        q: last.content,
        messages
      }),
      signal: AbortSignal.timeout(45000)
    }
  );

  if (!response.ok) {
    throw new Error("Azbry HTTP " + response.status);
  }

  const data = await response.json();
  const result = extractText(data);

  if (!result) throw new Error("Respons Azbry kosong.");
  return result;
}

async function callClaude(messages, attachments) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("Claude API key belum dikonfigurasi.");
  }

  const converted = messages.map(message => ({
    role: message.role,
    content: message.content
  }));

  if (attachments.length) {
    const last = converted[converted.length - 1];
    const content = [
      { type: "text", text: last.content }
    ];

    for (const file of attachments) {
      const decoded = decodeDataURL(file.data);

      if (!decoded.mime.startsWith("image/")) {
        throw new Error("Claude fallback hanya menerima gambar pada implementasi ini.");
      }

      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: decoded.mime,
          data: decoded.base64
        }
      });
    }

    last.content = content;
  }

  const response = await fetch(
    "https://api.anthropic.com/v1/messages",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: process.env.CLAUDE_MODEL || "claude-sonnet-5-5",
        max_tokens: 4096,
        messages: converted
      }),
      signal: AbortSignal.timeout(60000)
    }
  );

  if (!response.ok) {
    throw new Error("Claude HTTP " + response.status);
  }

  const data = await response.json();
  const result = extractText(data);

  if (!result) throw new Error("Respons Claude kosong.");
  return result;
}

async function callOpenAI(messages, attachments) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OpenAI API key belum dikonfigurasi.");
  }

  const input = messages.map(message => ({
    role: message.role,
    content: [
      {
        type: "input_text",
        text: typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content)
      }
    ]
  }));

  if (attachments.length) {
    const last = input[input.length - 1];

    for (const file of attachments) {
      const decoded = decodeDataURL(file.data);

      if (decoded.mime.startsWith("image/")) {
        last.content.push({
          type: "input_image",
          image_url: file.data,
          detail: "auto"
        });
      } else {
        last.content.push({
          type: "input_file",
          filename: file.name,
          file_data: file.data
        });
      }
    }
  }

  const response = await fetch(
    "https://api.openai.com/v1/responses",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.OPENAI_API_KEY
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-6.2-astra",
        input
      }),
      signal: AbortSignal.timeout(60000)
    }
  );

  if (!response.ok) {
    throw new Error("OpenAI HTTP " + response.status);
  }

  const data = await response.json();
  const result = extractText(data);

  if (!result) throw new Error("Respons OpenAI kosong.");
  return result;
}

export default async function handler(request) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405);
  }

  try {
    const body = await request.json();

    const messages = body.messages;
    const attachments = body.attachments || [];

    if (!Array.isArray(messages) || !messages.length) {
      return json({ error: "Pesan tidak valid." }, 400);
    }

    if (messages.length > MAX_HISTORY) {
      return json({ error: "Riwayat percakapan terlalu panjang." }, 400);
    }

    if (!Array.isArray(attachments) || attachments.length > 5) {
      return json({ error: "Maksimal 5 file." }, 400);
    }

    for (const file of attachments) {
      if (!file.name || typeof file.data !== "string") {
        return json({ error: "Data file tidak valid." }, 400);
      }

      if (file.data.length > MAX_FILE_SIZE * 1.4) {
        return json({ error: "Ukuran file melebihi batas 3 MB." }, 413);
      }
    }

    const validMessages = messages.every(message =>
      ["user", "assistant"].includes(message.role) &&
      (typeof message.content === "string")
    );

    if (!validMessages) {
      return json({ error: "Format riwayat percakapan tidak valid." }, 400);
    }

    const hasFiles = attachments.length > 0;
    const hasNonImage = attachments.some(file =>
      !file.type?.startsWith("image/")
    );

    const providers = hasNonImage
      ? [
          ["OpenAI", () => callOpenAI(messages, attachments)],
          ["Claude Official", () => callClaude(messages, attachments)]
        ]
      : hasFiles
        ? [
            ["Claude Official", () => callClaude(messages, attachments)],
            ["OpenAI", () => callOpenAI(messages, attachments)]
          ]
        : [
            ["Azbry Claude", () => callAzbry(messages)],
            ["Claude Official", () => callClaude(messages, [])],
            ["OpenAI", () => callOpenAI(messages, [])]
          ];

    const errors = [];

    for (const [provider, execute] of providers) {
      try {
        const result = await execute();

        return json({
          success: true,
          provider,
          result
        });
      } catch (error) {
        console.error(provider, error.message);
        errors.push(provider + ": " + error.message);
      }
    }

    return json({
      success: false,
      error: "Semua layanan AI gagal memberikan respons.",
      details: errors
    }, 502);

  } catch (error) {
    console.error("Chat backend:", error);

    return json({
      error: "Terjadi kesalahan pada backend."
    }, 500);
  }
}
