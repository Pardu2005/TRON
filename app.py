import os
import logging
import logging.handlers
from openai import OpenAI
from dataclasses import dataclass
import sys
import re
import time
import csv
import threading
from flask import Flask, request, jsonify, send_from_directory, abort
from flask_cors import CORS
import json
from datetime import datetime
from dotenv import load_dotenv

load_dotenv()

# Import features
from features import doubt_solver, quiz_generator, code_debugger, resume_analyzer

# Configure logging with rotation
log_handler = logging.handlers.RotatingFileHandler('tron_server.log', maxBytes=10_000_000, backupCount=5)
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(levelname)s - %(message)s',
    handlers=[log_handler, logging.StreamHandler()]
)
logger = logging.getLogger(__name__)

# =====================================================
# 🔑 API KEY + MODEL CONFIGURATION
# Set NVIDIA_API_KEY in .env or as an environment variable.
# Get a key from https://build.nvidia.com/settings/api-keys
# Change the model without touching code via NVIDIA_MODEL.
# =====================================================
try:
    from config_local import NVIDIA_API_KEY   # local file, never committed
except ImportError:
    NVIDIA_API_KEY = None

# Fall back to .env / environment when config_local.py has no key set
NVIDIA_API_KEY = NVIDIA_API_KEY or os.environ.get("NVIDIA_API_KEY")

NVIDIA_MODEL = os.environ.get("NVIDIA_MODEL", "nvidia/nemotron-3-ultra-550b-a55b")
NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1"

if not NVIDIA_API_KEY or NVIDIA_API_KEY == "PASTE_YOUR_NVIDIA_KEY_HERE":
    logger.error("NVIDIA_API_KEY is not set. Create config_local.py or set it in .env.")

HISTORY_FILE = "tron_history.csv"
MAX_HISTORY_ENTRIES = 1000
UPLOAD_FOLDER = 'uploads'
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

app = Flask(__name__, static_folder='.', static_url_path='')
CORS(app, origins=["*"])
ALLOWED_EXTENSIONS = {'pdf', 'doc', 'docx'}


class MockTkinter:
    def __init__(self, *args, **kwargs): pass
    def __getattr__(self, name): return MockTkinter()
    def __call__(self, *args, **kwargs): return MockTkinter()


def setup_mock_tkinter():
    mock_tk = MockTkinter()
    mock_tk.Tk = MockTkinter
    mock_tk.filedialog = MockTkinter()
    mock_tk.filedialog.askopenfilename = lambda **kwargs: None
    mock_tk.messagebox = MockTkinter()
    for mod in ['tkinter','tkinter.filedialog','tkinter.messagebox','tkinter.ttk','tkinter.font','tkinter.constants','_tkinter']:
        sys.modules[mod] = mock_tk
    logger.info("Tkinter mocked for web deployment")

setup_mock_tkinter()


@dataclass
class Config:
    input_mode: str = "text"
    max_retries: int = 3
    retry_delay: int = 2

    def __post_init__(self):
        if not NVIDIA_API_KEY or NVIDIA_API_KEY == "PASTE_YOUR_NVIDIA_KEY_HERE":
            raise ValueError("NVIDIA_API_KEY is required. Set it in .env or config_local.py.")
        try:
            OpenAI(api_key=NVIDIA_API_KEY, base_url=NVIDIA_BASE_URL)
            logger.info("NVIDIA client configured successfully")
        except Exception as e:
            logger.warning(f"NVIDIA client configuration failed: {e}")
            raise


class AudioHandler:
    def __init__(self, config: Config):
        self.config = config
        self.audio_available = False
        logger.info("Audio features delegated to frontend")

    def speak(self, text): return "Speech handled by frontend"
    def stop_speech(self): return "Stop speech handled by frontend"
    def listen(self): return None


class ResponseHandler:
    def __init__(self):
        try:
            self.client = OpenAI(api_key=NVIDIA_API_KEY, base_url=NVIDIA_BASE_URL)
            self.history = []
            self.model = True
            self.chat = self
            logger.info(f"NVIDIA Nemotron initialized successfully ({NVIDIA_MODEL})")
        except Exception as e:
            logger.error(f"Failed to initialize NVIDIA Nemotron: {e}", exc_info=True)
            self.client = None
            self.model = None
            self.chat = None

    def send_message(self, prompt):
        self._last_response = self.get_response(prompt)
        return self

    @property
    def text(self):
        return getattr(self, '_last_response', '')

    def get_response(self, prompt):
        if not self.client:
            return "Error: AI service unavailable. Please check configuration."

        for attempt in range(3):
            try:
                if attempt > 0:
                    time.sleep(2 * attempt)

                self.history.append({"role": "user", "content": prompt})
                response = self.client.chat.completions.create(
                    model=NVIDIA_MODEL,
                    messages=self.history,
                    max_tokens=3200,
                    temperature=0.7,
                    extra_body={"chat_template_kwargs": {"enable_thinking": False}},
                )
                response_text = (response.choices[0].message.content or "").strip()
                self.history.append({"role": "assistant", "content": response_text})
                if len(self.history) > 20:
                    self.history = self.history[-20:]
                return response_text or "No meaningful response generated."

            except Exception as e:
                # Drop the user message we just added so history stays clean on failure
                if self.history and self.history[-1].get("role") == "user":
                    self.history.pop()

                error_message = str(e).lower()
                if 'model_not_found' in error_message or 'decommissioned' in error_message:
                    # Retrying will never fix a retired model
                    logger.error(f"Model unavailable: {e}")
                    return "Error: AI model unavailable. Update NVIDIA_MODEL."
                elif 'quota' in error_message or 'rate' in error_message or 'limit' in error_message:
                    logger.error(f"Rate limit error (attempt {attempt + 1}): {e}")
                    if attempt < 2:
                        time.sleep(2 ** (attempt + 1))
                        continue
                    return "Error: API rate limit exceeded. Please try again later."
                elif 'invalid' in error_message and 'api' in error_message:
                    return "Error: Invalid API configuration."
                else:
                    logger.error(f"Error (attempt {attempt + 1}): {e}", exc_info=True)
                    if attempt < 2:
                        time.sleep(2)
                        continue
                    return "Error: Failed after 3 attempts."

        return "Error: Maximum retries reached."


class TRONAssistant:
    def __init__(self):
        try:
            self.config = Config()
            self.audio_handler = AudioHandler(self.config)
            self.response_handler = ResponseHandler()
            self.speech_thread = None
        except Exception as e:
            logger.error(f"Failed to initialize TRONAssistant: {e}", exc_info=True)
            self.config = None
            self.audio_handler = None
            self.response_handler = ResponseHandler()
            self.speech_thread = None

    def save_history(self, mode, query, response):
        try:
            if os.path.exists(HISTORY_FILE):
                with open(HISTORY_FILE, 'r', encoding='utf-8') as f:
                    lines = list(csv.reader(f))
                    if len(lines) > MAX_HISTORY_ENTRIES:
                        with open(HISTORY_FILE, 'w', newline='', encoding='utf-8') as f:
                            writer = csv.writer(f)
                            writer.writerow(['timestamp', 'mode', 'query', 'response'])
                            writer.writerows(lines[-MAX_HISTORY_ENTRIES + 1:])

            with open(HISTORY_FILE, 'a', newline='', encoding='utf-8') as file:
                writer = csv.writer(file)
                writer.writerow([datetime.now().strftime("%Y-%m-%d %H:%M:%S"), mode, query, response])

            os.makedirs("projects", exist_ok=True)
            output_file = os.path.join("projects", "TRON_project_conversation.txt")
            with open(output_file, 'a', encoding='utf-8') as f:
                f.write(f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {mode}\n")
                f.write(f"Query: {query}\nResponse: {response}\n\n")
        except Exception as e:
            logger.error(f"Failed to save history: {e}", exc_info=True)

    def format_response_for_web(self, response, mode):
        mode = mode.lower()
        formatters = {
            'quiz': self._format_quiz_content,
            'doubt': self._format_explanation_content,
            'code': self._format_code_content,
            'resume': self._format_resume_content
        }
        if mode in formatters:
            try:
                formatted_content = formatters[mode](response)
                return self._wrap_formatted_content(formatted_content, mode)
            except Exception as e:
                logger.error(f"Formatting error for {mode}: {e}", exc_info=True)
                return self._format_fallback(response)
        return self._format_fallback(response)

    def _wrap_formatted_content(self, content, mode):
        if mode == 'quiz':
            # The quiz formatter already returns a fully styled sheet.
            return content
        mode_config = {
            'quiz': {'color': 'cyan', 'icon': '🧠', 'title': 'Quiz Generated'},
            'doubt': {'color': 'purple', 'icon': '🤔', 'title': 'Doubt Resolved'},
            'code': {'color': 'red', 'icon': '🐛', 'title': 'Code Analysis'},
            'resume': {'color': 'yellow', 'icon': '📄', 'title': 'Resume Analysis'}
        }
        cfg = mode_config.get(mode, {'color': 'gray', 'icon': '', 'title': 'Response'})
        return f"""
        <div class="space-y-4">
            <div class="border-l-4 border-{cfg['color']}-400 pl-4">
                <h4 class="text-{cfg['color']}-400 font-semibold mb-2">{cfg['icon']} {cfg['title']}</h4>
            </div>
            <div class="bg-gray-800 p-4 rounded border border-{cfg['color']}-600">
                <div class="prose prose-invert max-w-none">{content}</div>
            </div>
        </div>"""

    def _format_fallback(self, response):
        safe = response.replace('&','&amp;').replace('<','&lt;').replace('>','&gt;').replace('\n','<br>')
        return f'<div class="space-y-4"><div class="bg-gray-800 p-4 rounded border border-gray-600"><div class="prose prose-invert max-w-none"><p class="text-gray-200">{safe}</p></div></div></div>'

    QUIZ_ANSWER_HEADING = re.compile(
        r'^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*'
        r'(?:answer\s*key|answers?(?:\s*(?:&|and)\s*explanations?)?|correct\s+answers?|solutions?)'
        r'\s*:?\s*(?:\*\*)?\s*$',
        re.I
    )

    QUIZ_QUESTION_START = re.compile(
        r'^\s*(?:\*\*)?\s*(?:Q(?:uestion)?\s*)?(\d{1,2})\s*[.):\-]\s*(?:\*\*)?\s*(.+?)\s*$',
        re.I
    )

    QUIZ_OPTION = re.compile(
        r'^\s*(?:[-*]\s*)?(?:\*\*)?\s*([A-Da-d])\s*[).:\-]\s*(?:\*\*)?\s*(.+?)\s*$'
    )

    QUIZ_INLINE_ANSWER = re.compile(
        r'^\s*(?:\*\*)?\s*(?:correct\s+)?answer\s*[:\-]?\s*\(?\s*([A-Da-d])\s*\)?\s*(.*)$',
        re.I
    )

    QUIZ_EXPLANATION = re.compile(
        r'^\s*(?:\*\*)?\s*(?:explanation|reason|why)\s*[:\-]\s*(?:\*\*)?\s*(.*)$',
        re.I
    )

    QUIZ_ANSWER_ITEM = re.compile(
        r'^\s*(?:\*\*)?\s*(?:Q(?:uestion)?\s*)?(\d{1,2})\s*[.):\-]?\s*(?:\*\*)?\s*'
        r'(?:(?:correct\s+)?answer\s*[:\-]?\s*)?(?:\*\*)?\s*([A-Da-d])\b\s*'
        r'(?:\*\*)?\s*[—–\-:.)]*\s*(.*)$',
        re.I
    )

    QUIZ_FENCE_LANGUAGES = re.compile(
        r'^(?:python3?|py|javascript|js|typescript|ts|java|cpp|c\+\+|c|sql|html|css|bash|sh|json|text|plaintext)$',
        re.I
    )

    QUIZ_CODE_LINE = re.compile(
        r'^\s*(?:def |class |import |from |print\(|for |while |if |elif |else:|return\b|try:|except\b|with )'
        r'|^\s*[A-Za-z_]\w*(?:\[[^\]]*\])?\s*=[^=]'
        r'|^\s*[A-Za-z_][\w.]*\s*\([^)]*\)\s*$'
        r'|^\s*#\s'
    )

    def _quiz_inline(self, text):
        text = re.sub(r'\*\*(.+?)\*\*', r'\1', text or '')
        text = re.sub(r'__(.+?)__', r'\1', text)
        text = re.sub(r'^\*\*|\*\*$', '', text)
        return self._escape_html(text.replace('`', '').strip())

    def _clean_quiz_text(self, text):
        text = (text or '').replace('\r\n', '\n').replace('\r', '\n')
        text = re.sub(
            r'<\s*/?\s*(?:details|summary|div|span|p|br|strong|b|em|i|ul|ol|li|h[1-6]|hr)\b[^>]*>',
            '', text, flags=re.I
        )
        text = re.sub(r'^\s*#{1,6}\s*', '', text, flags=re.M)
        text = re.sub(r'^\s*>\s*', '', text, flags=re.M)
        text = re.sub(r'^\s*(?:here (?:are|is)|sure[,!]?|below (?:are|is)|this (?:quiz|set))\b[^\n]*\n?', '', text, flags=re.I)
        text = re.sub(r'^\s*show answer\s*$', '', text, flags=re.I | re.M)
        text = re.sub(r'\n{3,}', '\n\n', text)
        return text.strip()

    @staticmethod
    def _split_quiz_sections(text):
        lines = text.split('\n')
        for index, line in enumerate(lines):
            if TRONAssistant.QUIZ_ANSWER_HEADING.match(line):
                return '\n'.join(lines[:index]), '\n'.join(lines[index + 1:])
        return text, ''

    def _parse_quiz_questions(self, text):
        questions = []
        current = None
        in_code = False
        in_explanation = False
        code_lines = []

        def flush_code():
            if current is not None and code_lines:
                current['code'].extend(code_lines)
            code_lines.clear()

        for raw_line in text.split('\n'):
            line = raw_line.rstrip()
            stripped = line.strip()

            if stripped.startswith('```'):
                in_code = not in_code
                if not in_code:
                    flush_code()
                continue
            if in_code:
                code_lines.append(line)
                continue
            if not stripped:
                in_explanation = False
                continue
            if self.QUIZ_FENCE_LANGUAGES.match(stripped):
                continue

            question_match = self.QUIZ_QUESTION_START.match(stripped)
            option_match = None if question_match else self.QUIZ_OPTION.match(stripped)
            answer_match = None if (question_match or option_match) else self.QUIZ_INLINE_ANSWER.match(stripped)
            explanation_match = None if (question_match or option_match or answer_match) else self.QUIZ_EXPLANATION.match(stripped)

            if question_match:
                flush_code()
                current = {
                    'number': int(question_match.group(1)),
                    'text': question_match.group(2).strip(' .:-'),
                    'options': [],
                    'code': [],
                    'answer': None,
                    'explanation': ''
                }
                questions.append(current)
                in_explanation = False
            elif option_match and current is not None:
                flush_code()
                current['options'].append((option_match.group(1).upper(), option_match.group(2).strip()))
                in_explanation = False
            elif answer_match and current is not None:
                current['answer'] = answer_match.group(1).upper()
                rest = answer_match.group(2).strip(' :—–-')
                if rest:
                    current['explanation'] = (current['explanation'] + ' ' + rest).strip()
                in_explanation = False
            elif explanation_match and current is not None:
                current['explanation'] = (current['explanation'] + ' ' + explanation_match.group(1)).strip()
                in_explanation = True
            elif current is not None:
                if in_explanation:
                    current['explanation'] = (current['explanation'] + ' ' + stripped).strip()
                elif not current['options'] and self.QUIZ_CODE_LINE.match(line):
                    code_lines.append(line)
                elif not current['options']:
                    current['text'] = (current['text'] + ' ' + stripped).strip()

        flush_code()
        return questions

    def _parse_quiz_answers(self, text):
        answers = {}
        if not text.strip():
            return answers
        current_number = None
        for raw_line in text.split('\n'):
            line = raw_line.strip()
            if not line:
                continue
            item = self.QUIZ_ANSWER_ITEM.match(line)
            if item:
                current_number = int(item.group(1))
                answers[current_number] = {
                    'key': item.group(2).upper(),
                    'explanation': item.group(3).strip(' :—–-')
                }
            elif current_number is not None:
                answers[current_number]['explanation'] = (
                    answers[current_number]['explanation'] + ' ' + line
                ).strip()
        return answers

    def _format_quiz_content(self, content):
        cleaned = self._clean_quiz_text(content)
        question_text, answer_text = self._split_quiz_sections(cleaned)
        questions = self._parse_quiz_questions(question_text)
        answers = self._parse_quiz_answers(answer_text)

        if not questions:
            safe = self._escape_html(cleaned).replace('\n', '<br>')
            return f'<div class="quiz-sheet"><div class="quiz-fallback">{safe}</div></div>'

        for question in questions:
            if question['number'] not in answers and question['answer']:
                answers[question['number']] = {
                    'key': question['answer'],
                    'explanation': question['explanation']
                }

        answerable = []
        for question in questions:
            answer_key = (answers.get(question['number']) or {}).get('key')
            option_keys = [option_key for option_key, _ in question['options']]
            question['correct_key'] = answer_key if answer_key in option_keys else None
            if question['correct_key']:
                answerable.append(question)

        count = len(questions)
        total = len(answerable)
        parts = [
            f'<div class="quiz-sheet" data-total="{total}">',
            '<div class="quiz-head">',
            '<span class="quiz-title">Quiz</span>',
            f'<span class="quiz-meta">{count} question{"s" if count != 1 else ""} &middot; tap an option to answer</span>',
            f'<span class="quiz-progress">0 of {total} answered</span>',
            '</div>',
            '<ol class="quiz-list">',
        ]

        for question in questions:
            parts.append('<li class="quiz-item">')
            parts.append(f'<p class="quiz-text">{self._quiz_inline(question["text"])}</p>')
            if question['code']:
                code = '\n'.join(question['code']).strip('\n')
                parts.append(f'<pre class="quiz-code"><code>{self._escape_html(code)}</code></pre>')
            if question['options']:
                parts.append('<ul class="quiz-options">')
                for key, option_text in question['options']:
                    label = (
                        f'<span class="quiz-opt-key">{key}</span>'
                        f'<span class="quiz-opt-text">{self._quiz_inline(option_text)}</span>'
                    )
                    if question['correct_key']:
                        correct_attr = ' data-correct="1"' if key == question['correct_key'] else ''
                        parts.append(
                            f'<li><button type="button" class="quiz-option" data-key="{key}"{correct_attr}>'
                            f'{label}</button></li>'
                        )
                    else:
                        parts.append(f'<li><div class="quiz-option quiz-option-static">{label}</div></li>')
                parts.append('</ul>')
            parts.append('</li>')

        parts.append('</ol>')

        if answerable:
            parts.append(
                '<div class="quiz-reveal" hidden>'
                '<button type="button" class="quiz-reveal-btn" aria-expanded="false">Show Answers</button>'
                '</div>'
            )
            parts.append('<div class="quiz-answers" hidden>')
            parts.append('<h5 class="quiz-answers-title">Answer Key</h5>')
            parts.append('<ol class="quiz-answer-list">')
            for question in answerable:
                item = answers[question['number']]
                explanation = (item.get('explanation') or '').strip()
                correct_text = ''
                for option_key, option_text in question['options']:
                    if option_key == question['correct_key']:
                        correct_text = option_text
                        break
                if not explanation and correct_text:
                    explanation = f'The correct choice is {question["correct_key"]}: {correct_text}'
                parts.append('<li class="quiz-answer">')
                parts.append(
                    '<div class="quiz-answer-head">'
                    f'<span class="quiz-answer-q">Q{question["number"]}</span>'
                    f'<span class="quiz-answer-key">{item["key"]}</span>'
                    + (f'<span class="quiz-answer-text">{self._quiz_inline(correct_text)}</span>' if correct_text else '')
                    + '</div>'
                )
                if explanation:
                    parts.append(f'<p class="quiz-explain">{self._quiz_inline(explanation)}</p>')
                parts.append('</li>')
            parts.append('</ol>')
            parts.append('</div>')

        parts.append('</div>')
        return ''.join(parts)

    def _format_explanation_content(self, content):
        # Escape HTML first, then apply markdown so tags aren't double-escaped
        content = self._escape_html(content)
        content = re.sub(r'\*\*(.*?)\*\*', r'<strong class="text-purple-300">\1</strong>', content)
        content = re.sub(r'\*(.*?)\*', r'<em class="text-purple-200">\1</em>', content)
        content = re.sub(r'`(.*?)`', r'<code class="bg-gray-700 px-2 py-1 rounded">\1</code>', content)
        paragraphs = content.split('\n\n')
        return ''.join(f'<p class="mt-3 text-gray-200">{p.replace(chr(10), "<br>")}</p>' for p in paragraphs if p.strip())

    def _format_code_content(self, content):
        lines = content.split('\n')
        formatted_lines = []
        in_code_block = False
        for line in lines:
            if line.strip().startswith('```'):
                if in_code_block:
                    formatted_lines.append('</code></pre>')
                    in_code_block = False
                else:
                    formatted_lines.append('<pre class="bg-gray-900 p-3 rounded border border-red-500 mt-3"><code class="text-red-200">')
                    in_code_block = True
                continue
            if in_code_block:
                formatted_lines.append(f'{self._escape_html(line)}\n')
            else:
                # Escape first, then apply bold markdown
                safe_line = self._escape_html(line)
                safe_line = re.sub(r'\*\*(.*?)\*\*', r'<strong class="text-red-300">\1</strong>', safe_line)
                if safe_line.strip():
                    formatted_lines.append(f'<p class="text-gray-200 mt-2">{safe_line}</p>')
        if in_code_block: formatted_lines.append('</code></pre>')
        return ''.join(formatted_lines)

    def _format_resume_content(self, content):
        lines = content.split('\n')
        formatted_lines = []
        for line in lines:
            line = line.strip()
            if not line: continue
            # Escape first, then apply bold markdown
            if line.startswith('* '):
                safe = self._escape_html(line[2:].strip())
                safe = re.sub(r'\*\*(.*?)\*\*', r'<strong class="text-yellow-300">\1</strong>', safe)
                formatted_lines.append(f'<div class="ml-4 mt-2 text-gray-200">• {safe}</div>')
            else:
                safe = self._escape_html(line)
                safe = re.sub(r'\*\*(.*?)\*\*', r'<strong class="text-yellow-300">\1</strong>', safe)
                formatted_lines.append(f'<p class="text-gray-200 mt-2">{safe}</p>')
        return ''.join(formatted_lines)

    def _escape_html(self, text):
        return text.replace('&','&amp;').replace('<','&lt;').replace('>','&gt;').replace('"','&quot;').replace("'","&#x27;")


def allowed_file(filename):
    return '.' in filename and filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS


def initialize_history_file():
    if not os.path.exists(HISTORY_FILE):
        try:
            with open(HISTORY_FILE, 'w', newline='', encoding='utf-8') as f:
                csv.writer(f).writerow(['timestamp', 'mode', 'query', 'response'])
        except IOError as e:
            logger.error(f"Failed to create history file: {e}")


def setup_app():
    try:
        initialize_history_file()
        os.makedirs("projects", exist_ok=True)
        os.makedirs(UPLOAD_FOLDER, exist_ok=True)
        logger.info("Application setup complete")
    except Exception as e:
        logger.error(f"Setup error: {e}", exc_info=True)


setup_app()

try:
    tron_instance = TRONAssistant()
    logger.info("TRON Assistant initialized")
except Exception as e:
    logger.error(f"Failed to initialize TRON: {e}", exc_info=True)
    tron_instance = None


# ── Flask Routes ──────────────────────────────────────────────────────────────

@app.route('/')
def serve_index():
    for html_file in ['index.html', 'tron_assistant_colored.html', 'Index.html']:
        if os.path.exists(html_file):
            return send_from_directory('.', html_file)
    return abort(404, description="HTML file not found")


@app.route('/favicon.ico')
def serve_favicon():
    if os.path.exists('favicon.ico'):
        return send_from_directory('.', 'favicon.ico', mimetype='image/x-icon')
    return '', 204


@app.route('/health')
def health_check():
    return jsonify({
        'status': 'healthy',
        'timestamp': datetime.now().isoformat(),
        'port': os.environ.get('PORT', 'unknown'),
        'tron_status': 'initialized' if tron_instance else 'failed'
    })


@app.route('/ping')
def ping():
    return jsonify({'status': 'pong', 'timestamp': datetime.now().isoformat()})


def build_context_from_sessions(context_session_ids):
    """Build context string from referenced sessions."""
    if not context_session_ids:
        return ""
    
    context_parts = []
    for sid in context_session_ids:
        session = server_sessions.get(sid)
        if not session:
            continue
        messages = session.get('messages', [])
        if not messages:
            continue
        
        # Build a readable summary of the session
        context_parts.append(f"\n--- Previous Chat: \"{session.get('title', 'Unnamed')}\" ({session.get('mode', 'chat')}) ---")
        for msg in messages[-10:]:  # Last 10 messages to avoid token bloat
            role = msg.get('role', 'unknown')
            content = msg.get('content', '')
            # Strip HTML for cleaner context
            import re
            clean_content = re.sub(r'<[^>]+>', '', content)
            clean_content = clean_content[:500]  # Limit per message
            context_parts.append(f"{role.capitalize()}: {clean_content}")
        context_parts.append("--- End of Previous Chat ---\n")
    
    return "\n".join(context_parts)


@app.route('/api/process', methods=['POST'])
def process_query():
    try:
        if not tron_instance:
            return jsonify({'error': 'Service unavailable', 'status': 'error'}), 503

        data = request.get_json()
        if not data:
            return jsonify({'error': 'No data received', 'status': 'error'}), 400

        mode = data.get('mode')
        query = data.get('query', '')
        input_mode = data.get('input_mode', 'text')  # text | speech | hybrid
        context_session_ids = data.get('context_session_ids', [])  # List of session IDs to include as context

        logger.info(f"Processing: mode={mode}, input_mode={input_mode}, query length={len(query)}, context_sessions={len(context_session_ids)}")

        mode_map = {
            'quiz': ("Quiz Generator", quiz_generator.generate_quiz),
            'doubt': ("Doubt Solver", doubt_solver.solve_doubt),
            'code': ("Code Debugger", lambda chat, q: code_debugger.explain_or_debug_code(chat, q)),
            'resume': ("Resume Analyzer", resume_analyzer.analyze_resume)
        }

        if mode not in mode_map:
            return jsonify({'error': f'Invalid mode: {mode}', 'status': 'error'}), 400

        if not query and mode != 'resume':
            return jsonify({'error': 'Query required', 'status': 'error'}), 400

        resume_text = None
        if mode == 'resume':
            resume_text = getattr(resume_analyzer, 'LOADED_RESUME', None)
            if not resume_text or not resume_text.strip():
                return jsonify({'error': 'Please upload a resume file first.', 'status': 'error'}), 400
            if not query.strip():
                query = "Provide a complete analysis of this resume."

        # Build context from referenced sessions
        context = build_context_from_sessions(context_session_ids)
        if context:
            query = f"{context}\n\nCurrent query: {query}"

        mode_name, handler = mode_map[mode]

        try:
            if mode == 'resume':
                raw_response = resume_analyzer.analyze_resume(
                    tron_instance.response_handler.chat,
                    query,
                    resume_text=resume_text,
                    history=getattr(resume_analyzer, 'RESUME_CHAT_HISTORY', None)
                )
            else:
                raw_response = handler(tron_instance.response_handler.chat, query)
            if not raw_response or not raw_response.strip():
                raw_response = "No response generated. Please try again."
        except Exception as ai_error:
            logger.error(f"AI error: {ai_error}", exc_info=True)
            error_msg = str(ai_error).lower()
            raw_response = ("API quota exceeded. Please try again later."
                           if 'quota' in error_msg or 'limit' in error_msg
                           else f"AI processing error: {str(ai_error)}")

        formatted_response = tron_instance.format_response_for_web(raw_response, mode)
        tron_instance.save_history(mode_name, query, raw_response)

        return jsonify({
            'response': formatted_response,
            'raw_response': raw_response,
            'mode': mode_name,
            'input_mode': input_mode,
            'timestamp': datetime.now().isoformat(),
            'status': 'success'
        })

    except Exception as e:
        logger.error(f"Process error: {e}", exc_info=True)
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/speech/transcribe', methods=['POST'])
def speech_transcribe():
    """
    Lightweight endpoint — transcription is done in the browser via Web Speech API.
    Frontend sends the already-transcribed text in the normal /api/process call.
    This endpoint is kept for compatibility / future server-side transcription.
    """
    return jsonify({
        'status': 'info',
        'message': 'Speech transcription is handled by the browser Web Speech API.',
        'note': 'Send the transcribed text via /api/process as a normal query.'
    })


@app.route('/api/speech/listen', methods=['POST'])
def speech_listen():
    return jsonify({'status': 'info', 'message': 'Speech recognition handled by frontend'})


@app.route('/api/speech/speak', methods=['POST'])
def speech_speak():
    try:
        data = request.get_json()
        if not data:
            return jsonify({'error': 'No data received', 'status': 'error'}), 400
        text = data.get('text', '')
        if not text:
            return jsonify({'error': 'No text provided', 'status': 'error'}), 400
        return jsonify({'status': 'success', 'message': 'Speech handled by frontend', 'text': text})
    except Exception as e:
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/speech/stop', methods=['POST'])
def speech_stop():
    return jsonify({'status': 'success', 'message': 'Speech stop handled by frontend'})


@app.route('/api/upload', methods=['POST'])
def upload_file():
    try:
        if 'file' not in request.files:
            return jsonify({'error': 'No file provided', 'status': 'error'}), 400
        file = request.files['file']
        if not file.filename:
            return jsonify({'error': 'No file selected', 'status': 'error'}), 400
        if file and allowed_file(file.filename):
            filename = file.filename
            filepath = os.path.join(UPLOAD_FOLDER, filename)
            file.save(filepath)
            logger.info(f"File uploaded: {filename}")
            if filename.lower().endswith(('.pdf', '.doc', '.docx')):
                try:
                    extracted_text = resume_analyzer.extract_text_from_file(filepath)
                    resume_analyzer.set_resume(extracted_text, filename)
                    return jsonify({
                        'status': 'success',
                        'message': f'File {filename} uploaded and processed',
                        'filename': filename,
                        'resume_loaded': True
                    })
                except Exception as e:
                    logger.error(f"Text extraction failed: {e}", exc_info=True)
                    return jsonify({'status': 'error', 'message': f'Failed to extract text: {str(e)}'}), 400
            return jsonify({'status': 'success', 'message': f'File {filename} uploaded', 'filename': filename})
        return jsonify({'error': 'Invalid file type', 'status': 'error'}), 400
    except Exception as e:
        logger.error(f"Upload error: {e}", exc_info=True)
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/resume/status', methods=['GET'])
def resume_status():
    resume_text = getattr(resume_analyzer, 'LOADED_RESUME', None)
    return jsonify({
        'status': 'success',
        'has_resume': bool(resume_text and resume_text.strip()),
        'filename': getattr(resume_analyzer, 'LOADED_RESUME_NAME', None)
    })


# In-memory session storage for cross-chat references (mirrors frontend sessions)
# Format: { session_id: { 'title': str, 'mode': str, 'messages': [{role, content}], 'updatedAt': int } }
server_sessions = {}


def register_session(session_id, title, mode, messages, updated_at):
    """Called by frontend to sync session state to server for cross-chat references."""
    server_sessions[session_id] = {
        'title': title,
        'mode': mode,
        'messages': messages,
        'updatedAt': updated_at
    }
    # Keep only last 50 sessions
    if len(server_sessions) > 50:
        oldest = min(server_sessions.keys(), key=lambda k: server_sessions[k]['updatedAt'])
        del server_sessions[oldest]


@app.route('/api/sessions', methods=['GET'])
def list_sessions():
    """List all sessions available for cross-chat reference."""
    try:
        sessions_list = []
        for sid, data in server_sessions.items():
            sessions_list.append({
                'id': sid,
                'title': data.get('title', 'Unnamed chat'),
                'mode': data.get('mode'),
                'messageCount': len(data.get('messages', [])),
                'updatedAt': data.get('updatedAt')
            })
        # Sort by most recent first
        sessions_list.sort(key=lambda x: x.get('updatedAt', 0), reverse=True)
        return jsonify({'sessions': sessions_list, 'status': 'success'})
    except Exception as e:
        logger.error(f"List sessions error: {e}", exc_info=True)
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/sessions/<session_id>', methods=['GET'])
def get_session(session_id):
    """Get full message history for a specific session."""
    try:
        session = server_sessions.get(session_id)
        if not session:
            return jsonify({'error': 'Session not found', 'status': 'error'}), 404
        return jsonify({
            'session': {
                'id': session_id,
                'title': session.get('title'),
                'mode': session.get('mode'),
                'messages': session.get('messages', []),
                'updatedAt': session.get('updatedAt')
            },
            'status': 'success'
        })
    except Exception as e:
        logger.error(f"Get session error: {e}", exc_info=True)
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/sessions/register', methods=['POST'])
def register_session_endpoint():
    """Register/update a session from the frontend."""
    try:
        data = request.get_json()
        if not data:
            return jsonify({'error': 'No data received', 'status': 'error'}), 400
        
        session_id = data.get('session_id')
        title = data.get('title', 'Unnamed chat')
        mode = data.get('mode')
        messages = data.get('messages', [])
        updated_at = data.get('updatedAt', int(time.time() * 1000))
        
        if not session_id:
            return jsonify({'error': 'session_id required', 'status': 'error'}), 400
        
        register_session(session_id, title, mode, messages, updated_at)
        return jsonify({'status': 'success'})
    except Exception as e:
        logger.error(f"Register session error: {e}", exc_info=True)
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/history', methods=['GET'])
def get_history():
    try:
        history_data = []
        if os.path.exists(HISTORY_FILE):
            with open(HISTORY_FILE, 'r', encoding='utf-8') as f:
                reader = csv.reader(f)
                next(reader, None)
                for row in reader:
                    if len(row) >= 4:
                        history_data.append({
                            'timestamp': row[0],
                            'mode': row[1],
                            'query': row[2][:100] + '...' if len(row[2]) > 100 else row[2],
                            'response': row[3][:200] + '...' if len(row[3]) > 200 else row[3]
                        })
        history_data.reverse()
        return jsonify({'history': history_data[:20], 'status': 'success'})
    except Exception as e:
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/history/clear', methods=['POST'])
def clear_history():
    try:
        if os.path.exists(HISTORY_FILE):
            os.remove(HISTORY_FILE)
            initialize_history_file()
        return jsonify({'status': 'success', 'message': 'History cleared'})
    except Exception as e:
        return jsonify({'error': str(e), 'status': 'error'}), 500


@app.route('/api/status', methods=['GET'])
def get_status():
    ai_status = 'available' if tron_instance and tron_instance.response_handler.model else 'unavailable'
    return jsonify({
        'status': 'online',
        'timestamp': datetime.now().isoformat(),
        'services': {
            'speech_recognition': 'browser_web_speech_api',
            'text_to_speech': 'browser_speech_synthesis',
            'ai_processing': ai_status
        }
    })


@app.errorhandler(400)
def bad_request(error):
    return jsonify({'error': getattr(error, 'description', 'Bad request'), 'status': 'error'}), 400

@app.errorhandler(404)
def not_found(error):
    return jsonify({'error': getattr(error, 'description', 'Not found'), 'status': 'error'}), 404

@app.errorhandler(500)
def internal_error(error):
    return jsonify({'error': 'Internal server error', 'status': 'error'}), 500


application = app

if __name__ == "__main__":
    try:
        port = int(os.environ.get('PORT', 10000))
        logger.info(f"Starting TRON Assistant server on port {port}")
        app.run(debug=False, host='0.0.0.0', port=port, threaded=True)
    except KeyboardInterrupt:
        logger.info("Server interrupted by user")
    except Exception as e:
        logger.error(f"Server error: {e}", exc_info=True)
        sys.exit(1)