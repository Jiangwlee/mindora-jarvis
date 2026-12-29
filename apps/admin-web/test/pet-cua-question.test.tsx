import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CuaQuestionCard } from '../src/pet/CuaQuestionCard';

describe('桌宠后台提问卡', () => {
  it.each([[], ['左边', '右边']].map(options => ({ options })))('可直接输入、取消，选项按原顺序显示 $options', ({ options }) => {
    const question = { id: 'q', message: '下一步怎么做？', options };
    const html = renderToStaticMarkup(<CuaQuestionCard question={question} answer={() => false} />);
    expect(html).toContain('data-interactive');
    expect(html).toContain('下一步怎么做？');
    expect(html).toContain('跳过这步');
    expect(html).toContain('全部取消');
    expect(html).toContain('aria-label="回复当前问题"');
    expect(html).not.toContain('autofocus');
    expect(html.match(/<button/g)).toHaveLength(3 + options.length);
    if (options.length) expect(html).toMatch(/左边.*右边/);
  });
});
