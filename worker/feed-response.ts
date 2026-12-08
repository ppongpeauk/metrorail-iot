// Count decoded bytes as they arrive. Content-Length can be absent or describe
// compressed bytes, while the protobuf and ZIP decoders need a complete buffer.
export function boundedFeed(
  response: Response,
  maximumBytes: number,
): Response {
  if (!response.ok || !response.body) return response;
  let received = 0;
  return new Response(
    response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > maximumBytes)
            throw new Error("WMATA feed exceeds the configured memory budget.");
          controller.enqueue(chunk);
        },
      }),
    ),
  );
}
