def generate_quiz(chat, topic: str) -> str:
    prompt = f"""You are TRON, an expert quiz creator.

Create exactly 5 multiple-choice questions on the topic: {topic}

Follow this output format exactly (plain text, no markdown, no HTML, no emojis):

Q1. <question text>
A) <option>
B) <option>
C) <option>
D) <option>

Q2. <question text>
A) <option>
B) <option>
C) <option>
D) <option>

(continue for Q3, Q4 and Q5)

ANSWER KEY
1. <correct letter> - <one or two sentence explanation>
2. <correct letter> - <one or two sentence explanation>
(continue for 3, 4 and 5)

Rules:
- Exactly four options per question, labelled A) B) C) D).
- Do not include the answer or explanation inside the question section.
- Put every answer and explanation only in the ANSWER KEY section at the end.
- If a code snippet is needed, wrap it in triple backticks with the language name and keep it short.
- Never use <details>, <summary>, <br>, or any other HTML tags.
- Never use markdown headings, bold markers, bullets or tables.
- Keep each question clear and self-contained.
"""
    response = chat.send_message(prompt)
    return response.text.strip()
