![PromptDistill](assets/banner.png)

# PromptDistill

[PromptDistill](https://promptdistill.app)

PromptDistill turns a brief into a finished prompt, describe your goal and it composes the prompt from proven patterns, roles, structure, constraints, examples and more. Every value stays yours anyways, so you can swap, refine, re-run and test until it reads the way you want. Then copy it as structured text or portable YAML. This repository provides standalone Python and JavaScript clients for the hosted API. Enter your PromptDistill API key and run the client.

**API:** `POST https://promptdistill.app/v1/prompts`

## One key, two runtimes

Copy `.env.example` to `.env` in the project root and replace the placeholder:

```dotenv
PROMPTDISTILL_API_KEY=replace-with-your-api-key
```

Run either client from that directory:

```bash
# Python 3.10+
python python/promptdistill.py "Write a launch email for my developer tool"

# Node.js 22+
node javascript/promptdistill.mjs "Write a launch email for my developer tool"
```

Both print the complete JSON response. Add `--prompt-only` for just the finished prompt, or `--request examples/request.json` instead of a brief to supply context and generation options. Provide your API key through the client, an environment variable or `.env`. Keep keys in server-side code.

A spinner displays elapsed time during generation. Use `--no-progress` to hide it. `--timeout 600` allows a longer wait.

## Connect your application

Copy the relevant client file into your application. The JavaScript client also includes [TypeScript declarations](javascript/promptdistill.d.mts).

**Python**

```python
from promptdistill import PromptDistill, PromptDistillError

client = PromptDistill()
try:
    result = client.create(
        brief="Write a launch email for my developer tool",
        context="warm tone; under 150 words; one call to action",
        role="creator",
        contentType="text",
        features=["hierarchical", "requirements"],
    )
    print(result["prompt"])
    print(result["yaml"])
except PromptDistillError as error:
    print(error.status, error.code, str(error))
```

**JavaScript**

```javascript
import { PromptDistill, PromptDistillError } from './promptdistill.mjs';

const client = new PromptDistill();
try {
  const result = await client.create({
    brief: 'Write a launch email for my developer tool',
    context: 'warm tone; under 150 words; one call to action',
    role: 'creator',
    contentType: 'text',
    features: ['hierarchical', 'requirements'],
  });
  console.log(result.prompt);
  console.log(result.yaml);
} catch (error) {
  if (!(error instanceof PromptDistillError)) throw error;
  console.error(error.status, error.code, error.message);
}
```

**Request fields**

| Field | Required | Purpose / accepted values |
|---|:---:|---|
| `brief` | Yes | The goal the prompt should accomplish. |
| `context` | No | Tone, length, constraints and background information. |
| `role` | No | `creator`, `developer`, `business`, `general` |
| `contentType` | No | `text` or `image`; the service defaults to `text`. |
| `targetModel` | No | An optional model hint. |
| `features` | No | An array of feature labels listed below. |

Supported features:

- `variants`
- `hierarchical`
- `requirements`
- `input-safety`
- `guided-examples`
- `reference-examples`
- `visual-structure`

**Response fields**

| Field | Contents |
|---|---|
| `prompt` | The finished prompt. |
| `sections` | Instruction, context, input and output breakdown. |
| `yaml` | A portable YAML representation. |
| `variables` | Editable values and their alternatives. |
| `targetStyle` | Model tier and related style information. |
| `score`, `variants` | Optional assessment and alternative prompts; supported when variants are enabled. |

**Timeouts and connections**

| Client | Default | Configuration |
|---|---|---|
| Python | 300-second socket timeout | `timeout` |
| JavaScript | 300-second request deadline | `timeoutMs` |

**Errors and retries**

- Errors include a code, message and HTTP status when available.
- Retries are off by default. `max_retries=1` in Python or `maxRetries: 1` in JavaScript enables one retry for HTTP **429, 500 or 503**.
- Retries use backoff and respect `Retry-After`. Each retry sends another POST.
- A requested wait longer than 30 seconds is exposed through the error without an automatic retry.
- Authentication and validation failures are not retried.

<details>
<summary>Run tests</summary>

```bash
python tests/test-python.py
node --test tests/javascript.test.mjs
```

</details>
