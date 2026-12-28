"""Synthetic screen tests. No meeting credentials or real QR material."""
import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw, ImageFont
import zxingcpp
import observe


class ObservationTests(unittest.TestCase):
    def test_states(self):
        for text, qr, expected in [
            ('微信登录其他登录方式手机号邮箱SSO企业微信', False, 'login_required'),
            ('服务协议与隐私条款不同意同意', False, 'consent'),
            ('微信登录请使用微信扫描二维码', True, 'attention'),
            ('企业微信登录请使用企业微信扫描二维码登录', True, 'scan'),
            ('企业微信登录扫码成功请在手机端确认登录', False, 'confirm'),
            ('企业微信登录二维码已过期点击刷新', True, 'expired'),
            ('账号在其他设备登录请重新登录', False, 'reauth_required'),
            ('加入会议快速会议预定会议历史会议', False, 'ready'),
            ('已登录加入会议快速会议暂无会议', False, 'ready'),
            ('重新登录加入会议快速会议', False, 'reauth_required'),
            ('登录加入会议快速会议', False, 'attention'),
            ('加入会议', False, 'attention'),
            ('意外弹窗', False, 'attention'),
        ]:
            with self.subTest(state=expected):
                self.assertEqual(observe.classify(text, qr), expected)

    def test_readonly_and_stale_action(self):
        # A changed foreground window must invalidate a pending click.
        window = ('1', 437, 307, 406, 184)
        with patch.object(observe, 'observe', return_value=('consent', window, (336, 143), None)), \
             patch.object(observe, 'active_window', return_value=None), patch.object(observe, 'command') as click:
            for action in ('status', 'login', 'qr', 'agree'):
                self.assertEqual(observe.inspect(action), ('attention', None))
            click.assert_not_called()

    def test_no_automatic_agreement(self):
        window = ('1', 437, 307, 406, 184)
        with patch.object(observe, 'observe', return_value=('consent', window, (336, 143), None)), \
             patch.object(observe, 'active_window', return_value=window), patch.object(observe, 'command') as click:
            self.assertEqual(observe.inspect('login'), ('consent', None))
            click.assert_not_called()

    def test_qr_and_chinese_ocr(self):
        image = Image.new('RGB', (338, 434), 'white')
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 17, index=2)
        draw.text((169, 117), '请使用企业微信扫描二维码登录', font=font, anchor='mm', fill='black')
        label = observe.ocr(image, (44, 103, 298, 133), 7)
        self.assertIn('企业微信', label)
        raw = memoryview(zxingcpp.write_barcode(zxingcpp.BarcodeFormat.QRCode, 'interva-ci', width=170, height=170))
        image.paste(Image.frombytes('L', (raw.shape[1], raw.shape[0]), raw.tobytes()), (84, 145))
        found = observe.codes(image)
        self.assertEqual(len(found), 1)
        grid = observe.qr_grid(image, found[0])
        self.assertIsNotNone(grid)
        self.assertEqual(grid.height, grid.width)
        self.assertGreaterEqual(grid.width, 29)


if __name__ == '__main__':
    unittest.main()
