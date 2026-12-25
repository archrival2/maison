// The installer's window: the setup pages' look, with the logo on yellow on the left. This file is only what is shown;
// Wizard.cs does the work.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace Maison.Setup
{
    /// <summary>What the installer can do to this PC.</summary>
    public enum Work { Install, Update, Repair, Remove }

    /// <summary>An update: from which version to which, and what is new.</summary>
    public class News { public string From, To; public IList<string> Items = new string[0]; }

    public class SetupWindow : Window
    {
        static Brush Hex(string c) { var b = (Brush)new BrushConverter().ConvertFromString(c); b.Freeze(); return b; }
        static readonly Brush Ink = Hex("#141414"), Ink2 = Hex("#5b5b5b"), Yellow = Hex("#f4c21f"), Critical = Hex("#b3262a"), Foot = Hex("#f2f2f2");

        readonly StackPanel page = new StackPanel();
        readonly StackPanel buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        TextBlock step;

        /// <summary>The person closed the window or chose Cancel. True lets the window close.</summary>
        public Func<bool> Leaving = () => true;

        public SetupWindow()
        {
            Title = "Maison Setup";
            SizeToContent = SizeToContent.WidthAndHeight;
            ResizeMode = ResizeMode.CanMinimize;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            FontFamily = new FontFamily("Segoe UI");
            FontSize = 15;
            Foreground = Ink;
            Background = Brushes.White;
            UseLayoutRounding = true;
            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Display);
            Resources.MergedDictionaries.Add((ResourceDictionary)XamlReader.Parse(Styles));

            var side = new DockPanel { Background = Yellow, LastChildFill = false, ClipToBounds = true };
            var mark = Shape(Art.Logo, 218);
            mark.Margin = new Thickness(24, 28, 0, 0);
            DockPanel.SetDock(mark, Dock.Top);
            side.Children.Add(mark);
            // The O is cut off by the bottom of the panel, as on the setup pages.
            var o = Shape(Art.Mark, 218);
            o.Margin = new Thickness(24, 0, 0, -48);
            DockPanel.SetDock(o, Dock.Bottom);
            side.Children.Add(o);

            var right = new Border { Padding = new Thickness(36, 32, 36, 16), Child = page };
            var foot = new Border { Background = Foot, Padding = new Thickness(20, 0, 20, 0), Child = buttons };
            var grid = new Grid { Width = 800, Height = 540 };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(266) });
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            grid.RowDefinitions.Add(new RowDefinition());
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(72) });
            Grid.SetColumn(right, 1);
            Grid.SetRow(foot, 1);
            Grid.SetColumnSpan(foot, 2);
            grid.Children.Add(side);
            grid.Children.Add(right);
            grid.Children.Add(foot);
            Content = grid;
            Closing += (s, e) => e.Cancel = !Leaving();
        }

        // ---- the pages ---------------------------------------------------------------------------------------------

        /// <summary>The first page: what Maison is, and the programs that come with it.</summary>
        public void Welcome(bool update, News news, IList<Missing> missing, bool winget, string error, Action install, Action again)
        {
            var parts = new List<UIElement>();
            if (news != null) parts.Add(Bold($"{news.From}  \u2192  {news.To}", $"From version {news.From} to {news.To}"));
            if (update) parts.Add(Text("Your settings and jobs are kept. Maison restarts after the update."));
            else parts.Add(Text("Maison runs your builds and tests on the machines you already own."));
            if (missing.Count > 0)
            {
                parts.Add(Text(missing.Count == 1 ? "Required program:" : "Required programs:"));
                parts.Add(List(missing.Select(m => winget ? (UIElement)Text(m.Name + (m.What == null ? "" : ", " + m.What)) : Links(m.Name + ", from ", m.Page, ""))));
                parts.Add(winget
                    ? Text(missing.Count == 1 ? "winget installs it from its publisher. By continuing, you accept its terms." : "winget installs them from their publishers. By continuing, you accept their terms.")
                    : Text($"Install {(missing.Count == 1 ? "it" : "them")}, then choose Check again."));
            }
            if (news != null && news.Items.Count > 0)
            {
                parts.Add(Bold("What's new", null));
                // The keyboard scrolls it too.
                var all = new ScrollViewer { Content = List(news.Items.Select(i => (UIElement)Text(i.Replace("`", "")))), VerticalScrollBarVisibility = ScrollBarVisibility.Auto, MaxHeight = missing.Count > 0 || error != null ? 84 : 220, Focusable = true, Margin = new Thickness(0, 0, 0, 10) };
                AutomationProperties.SetName(all, "What's new");
                parts.Add(all);
            }
            if (error != null) parts.Add(Alert(error));
            var verb = update ? "Update" : "Install";
            Show(update ? "Update Maison" : "Install Maison", parts, Second("Cancel", Close),
                missing.Count > 0 && !winget ? Primary("Check again", again) : Primary(missing.Count == 0 ? verb : update ? "Install and update" : missing.Count == 1 ? "Install both" : missing.Count == 2 ? "Install all three" : "Install all four", install));
        }

        /// <summary>While it works. `Step` says what it is doing.</summary>
        public void Working(Work work, Action cancel)
        {
            step = Text(work == Work.Repair || work == Work.Remove || cancel != null ? "Waiting for permission from Windows" : "Preparing");
            AutomationProperties.SetLiveSetting(step, AutomationLiveSetting.Polite);
            var bar = new ProgressBar { IsIndeterminate = true, Height = 10, Margin = new Thickness(0, 6, 0, 14), Foreground = Yellow, Background = Brushes.White, BorderBrush = Ink, BorderThickness = new Thickness(1) };
            AutomationProperties.SetName(bar, "Progress");
            Show(new Dictionary<Work, string> { [Work.Install] = "Installing Maison", [Work.Update] = "Updating Maison", [Work.Repair] = "Repairing Maison", [Work.Remove] = "Removing Maison" }[work],
                new UIElement[] { bar, step }, cancel == null ? null : Second("Cancel", cancel));
        }

        public void Step(string text) { if (step != null) step.Text = text; }

        /// <summary>Installed on a PC that has no pool or worker yet: how to go on.</summary>
        public void Installed(Action<bool> setUp)
        {
            var web = Choice("In your browser", "Recommended", true);
            var term = Choice("In the terminal", "Text-based setup", false);
            Show("Maison is installed", new UIElement[] { Text("Choose how to set it up."), web, term }, null, Primary("Set up Maison", () => setUp(web.IsChecked == true)));
        }

        /// <summary>Done, with nothing left to do here.</summary>
        public void Done(string heading, string text)
        {
            Show(heading, new UIElement[] { Text(text) }, null, Primary("Close", Close));
        }

        /// <summary>This very version is on the PC already.</summary>
        public void Here(string version, Action repair, Action remove, Action open)
        {
            Show("Maison is already installed", new UIElement[] { Text(version == null ? "This PC has the same version as this installer." : $"Version {version}"), Link("Repair program files", repair), Link("Remove Maison", remove) }, Second("Close", Close), Primary("Open Maison", open));
        }

        public void AskRemove(Action back, Action<bool> remove)
        {
            var data = new CheckBox { Content = Two("Also delete data", "Settings, keys, jobs and logs on this PC. This can't be undone.") };
            AutomationProperties.SetName(data, "Also delete data");
            Show("Remove Maison?", new UIElement[] { Text("This stops Maison and deletes its program files. Settings and jobs are kept."), data }, Second("Back", back), Primary("Remove", () => remove(data.IsChecked == true)));
        }

        public void Failed(string heading, string text, string log)
        {
            var parts = new List<UIElement> { Text(text) };
            if (log != null) parts.Add(Small("Log: " + log));
            Show(heading, parts, null, Primary("Close", Close));
        }

        // ---- the parts ---------------------------------------------------------------------------------------------

        void Show(string heading, IEnumerable<UIElement> parts, params Button[] choices)
        {
            page.Children.Clear();
            var h = new TextBlock { Text = heading, FontSize = 30, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 16) };
            page.Children.Add(h);
            foreach (var p in parts) page.Children.Add(p);
            buttons.Children.Clear();
            foreach (var b in choices.Where(b => b != null)) buttons.Children.Add(b);
            var main = choices.LastOrDefault(b => b != null);
            Dispatcher.BeginInvoke(DispatcherPriority.Input, new Action(() => main?.Focus()));
        }

        /// <summary>A shape of the logo, as wide as asked.</summary>
        static Path Shape(string outline, double width) => new Path { Data = Geometry.Parse(outline), Fill = Ink, Width = width, Stretch = Stretch.Uniform, HorizontalAlignment = HorizontalAlignment.Left };

        static TextBlock Text(string t) => new TextBlock { Text = t, TextWrapping = TextWrapping.Wrap, LineHeight = 23, Margin = new Thickness(0, 0, 0, 13) };
        static TextBlock Bold(string t, string spoken) { var x = Text(t); x.FontWeight = FontWeights.SemiBold; x.Margin = new Thickness(0, 0, 0, 8); if (spoken != null) AutomationProperties.SetName(x, spoken); return x; }
        static TextBlock Small(string t) { var x = Text(t); x.FontSize = 13; x.LineHeight = 19; x.Foreground = Ink2; return x; }
        static TextBlock Alert(string t) { var x = Text(t); x.Foreground = Critical; AutomationProperties.SetLiveSetting(x, AutomationLiveSetting.Assertive); return x; }
        static UIElement List(IEnumerable<UIElement> items)
        {
            var s = new StackPanel { Margin = new Thickness(4, 0, 0, 13) };
            foreach (var i in items)
            {
                var row = new DockPanel { Margin = new Thickness(0, 0, 0, 5) };
                var dot = new Ellipse { Width = 5, Height = 5, Fill = Ink, Margin = new Thickness(0, 10, 11, 0), VerticalAlignment = VerticalAlignment.Top };
                DockPanel.SetDock(dot, Dock.Left);
                ((FrameworkElement)i).Margin = new Thickness(0);
                row.Children.Add(dot);
                row.Children.Add(i);
                s.Children.Add(row);
            }
            return s;
        }
        static TextBlock Links(string before, string address, string after)
        {
            var t = Text("");
            var a = new Hyperlink(new Run(address)) { NavigateUri = new Uri(address), Foreground = Ink };
            a.RequestNavigate += (s, e) => Process.Start(new ProcessStartInfo(e.Uri.AbsoluteUri) { UseShellExecute = true });
            t.Inlines.Add(new Run(before));
            t.Inlines.Add(a);
            t.Inlines.Add(new Run(after));
            return t;
        }
        static UIElement Link(string text, Action go)
        {
            var t = Text("");
            var a = new Hyperlink(new Run(text)) { Foreground = Ink };
            a.Click += (s, e) => go();
            t.Inlines.Add(a);
            return t;
        }
        static StackPanel Two(string name, string sub)
        {
            var s = new StackPanel { Margin = new Thickness(8, 0, 0, 0) };
            s.Children.Add(new TextBlock { Text = name, FontWeight = FontWeights.SemiBold });
            s.Children.Add(new TextBlock { Text = sub, Foreground = Ink2, FontSize = 14, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 0), MaxWidth = 400, HorizontalAlignment = HorizontalAlignment.Left });
            return s;
        }
        static RadioButton Choice(string name, string sub, bool on)
        {
            var r = new RadioButton { Content = Two(name, sub), IsChecked = on, GroupName = "how", Margin = new Thickness(0, 4, 0, 12) };
            AutomationProperties.SetName(r, $"{name}. {sub}");
            return r;
        }
        Button Primary(string text, Action go) => Make(text, go, "primary", true);
        Button Second(string text, Action go) => Make(text, go, "second", false);
        Button Make(string text, Action go, string style, bool isDefault)
        {
            var b = new Button { Content = text, Style = (Style)Resources[style], IsDefault = isDefault, IsCancel = text == "Cancel", Margin = new Thickness(10, 0, 0, 0) };
            b.Click += (s, e) => go();
            return b;
        }

        const string Styles = @"
<ResourceDictionary xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>
  <Style x:Key='base' TargetType='Button'>
    <Setter Property='MinWidth' Value='100'/><Setter Property='Height' Value='38'/><Setter Property='Padding' Value='20,0'/>
    <Setter Property='FontSize' Value='15'/><Setter Property='Cursor' Value='Hand'/><Setter Property='FocusVisualStyle' Value='{x:Null}'/>
    <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='Button'>
      <Grid>
        <Border x:Name='ring' CornerRadius='9' BorderThickness='2' BorderBrush='Transparent' Margin='-4'/>
        <Border CornerRadius='6' Background='{TemplateBinding Background}' BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='1' Padding='{TemplateBinding Padding}'>
          <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center' Margin='0,-1,0,1'/>
        </Border>
      </Grid>
      <ControlTemplate.Triggers>
        <Trigger Property='IsKeyboardFocused' Value='True'><Setter TargetName='ring' Property='BorderBrush' Value='#141414'/></Trigger>
      </ControlTemplate.Triggers>
    </ControlTemplate></Setter.Value></Setter>
  </Style>
  <Style x:Key='primary' TargetType='Button' BasedOn='{StaticResource base}'>
    <Setter Property='Background' Value='#f4c21f'/><Setter Property='BorderBrush' Value='#141414'/><Setter Property='Foreground' Value='#141414'/><Setter Property='FontWeight' Value='SemiBold'/>
    <Style.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter Property='Background' Value='#ffd75a'/></Trigger></Style.Triggers>
  </Style>
  <Style x:Key='second' TargetType='Button' BasedOn='{StaticResource base}'>
    <Setter Property='Background' Value='White'/><Setter Property='BorderBrush' Value='#7d7d7d'/><Setter Property='Foreground' Value='#141414'/>
    <Style.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter Property='BorderBrush' Value='#141414'/></Trigger></Style.Triggers>
  </Style>
  <Style TargetType='RadioButton'>
    <Setter Property='Cursor' Value='Hand'/><Setter Property='FocusVisualStyle' Value='{x:Null}'/>
    <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='RadioButton'>
      <DockPanel Background='Transparent'>
        <Grid DockPanel.Dock='Left' Width='26' Height='26' VerticalAlignment='Top' Margin='-4,-2,0,0'>
          <Border x:Name='ring' CornerRadius='13' BorderThickness='2' BorderBrush='Transparent'/>
          <Border x:Name='box' Margin='4' CornerRadius='9' BorderThickness='1.5' BorderBrush='#7d7d7d' Background='White'/>
          <Ellipse x:Name='mark' Width='9' Height='9' Fill='#141414' Visibility='Collapsed'/>
        </Grid>
        <ContentPresenter/>
      </DockPanel>
      <ControlTemplate.Triggers>
        <Trigger Property='IsChecked' Value='True'><Setter TargetName='mark' Property='Visibility' Value='Visible'/><Setter TargetName='box' Property='BorderBrush' Value='#141414'/></Trigger>
        <Trigger Property='IsKeyboardFocused' Value='True'><Setter TargetName='ring' Property='BorderBrush' Value='#141414'/></Trigger>
      </ControlTemplate.Triggers>
    </ControlTemplate></Setter.Value></Setter>
  </Style>
  <Style TargetType='CheckBox'>
    <Setter Property='Cursor' Value='Hand'/><Setter Property='FocusVisualStyle' Value='{x:Null}'/>
    <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='CheckBox'>
      <DockPanel Background='Transparent'>
        <Grid DockPanel.Dock='Left' Width='26' Height='26' VerticalAlignment='Top' Margin='-4,-2,0,0'>
          <Border x:Name='ring' CornerRadius='8' BorderThickness='2' BorderBrush='Transparent'/>
          <Border x:Name='box' Margin='4' CornerRadius='4' BorderThickness='1.5' BorderBrush='#7d7d7d' Background='White'/>
          <Path x:Name='mark' Data='M8 13.5 11.5 17 18.5 9.5' Stroke='White' StrokeThickness='2' Visibility='Collapsed'/>
        </Grid>
        <ContentPresenter/>
      </DockPanel>
      <ControlTemplate.Triggers>
        <Trigger Property='IsChecked' Value='True'><Setter TargetName='mark' Property='Visibility' Value='Visible'/><Setter TargetName='box' Property='BorderBrush' Value='#141414'/><Setter TargetName='box' Property='Background' Value='#141414'/></Trigger>
        <Trigger Property='IsKeyboardFocused' Value='True'><Setter TargetName='ring' Property='BorderBrush' Value='#141414'/></Trigger>
      </ControlTemplate.Triggers>
    </ControlTemplate></Setter.Value></Setter>
  </Style>
</ResourceDictionary>";
    }
}
