from wxlink.extract import extract_html
from wxlink.render import build_note, render_markdown
from wxlink.summarize import SummaryResult
from wxlink.utils import canonicalize_url, sanitize_filename


def test_canonicalize_strips_tracking():
    url = "https://Example.com/a/b?utm_source=x&id=2&fbclid=y#frag"
    assert canonicalize_url(url) == "https://example.com/a/b?id=2"


def test_canonicalize_keeps_wechat_params():
    url = "https://mp.weixin.qq.com/s/abc?__biz=1&mid=2&idx=3&sn=4"
    assert "mid=2" in canonicalize_url(url)


def test_sanitize_filename():
    assert sanitize_filename('a/b:c*?"<>|') == "a b c"
    assert len(sanitize_filename("长" * 100)) == 60


def test_extract_html_basic():
    html = """
    <html lang="zh"><head><meta property="og:title" content="测试标题">
    <meta name="author" content="作者"></head>
    <body><article><h1>测试标题</h1>
    <p>这是第一段正文，包含足够多的文字来通过提取阈值。这是第一段正文。</p>
    <p>这是第二段正文，继续补充内容，让提取器认为这是一篇真正的文章。</p>
    <img src="https://example.com/a.png" alt="图">
    </article></body></html>
    """
    article = extract_html(html, "https://example.com/post")
    assert article.title == "测试标题"
    assert article.author == "作者"
    assert "第一段正文" in article.markdown
    assert "a.png" in article.markdown


def test_render_note_has_frontmatter_and_summary():
    article = extract_html(
        "<html><body><article><h1>标题</h1><p>" + "正文内容。" * 30 + "</p></article></body></html>",
        "https://example.com/x",
    )
    summary = SummaryResult(summary="- 要点一\n- 要点二", tags=["测试"], source="ai")
    note = build_note(article, summary, saved_at="2026-11-27T08:00:00+08:00")
    text = render_markdown(note)
    assert text.startswith("---\n")
    assert "## AI 摘要" in text
    assert "- 要点一" in text
    assert "来源/微信" in text
